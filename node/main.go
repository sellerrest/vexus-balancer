package main

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"flag"
	"fmt"
	"log"
	"math"
	"math/big"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

type Target struct {
	ID            string `json:"id"`
	Address       string `json:"address"`
	Weight        int    `json:"weight"`
	Enabled       bool   `json:"enabled"`
	LoadURL       string `json:"load_url"`
	ProxyProtocol string `json:"proxy_protocol,omitempty"`
}
type Backend struct {
	ID        string   `json:"id"`
	Name      string   `json:"name"`
	Algorithm string   `json:"algorithm"`
	HashTTL   int64    `json:"hash_ttl"`
	Targets   []Target `json:"targets"`
}
type Route struct {
	RateGroup     string            `json:"rate_group,omitempty"`
	AllowedALPN   []string          `json:"allowed_alpn,omitempty"`
	SNI           string            `json:"sni"`
	Path          string            `json:"path"`
	Headers       map[string]string `json:"headers"`
	BackendID     string            `json:"backend_id"`
	Scheme        string            `json:"scheme"`
	ALPN          string            `json:"alpn"`
	TLSVerify     *bool             `json:"tls_verify,omitempty"`
	TLSServerName string            `json:"tls_server_name"`
}
type Listener struct {
	ID           string   `json:"id"`
	Name         string   `json:"name"`
	Bind         string   `json:"bind"`
	Mode         string   `json:"mode"`
	Protocol     string   `json:"protocol"`
	TLS          bool     `json:"tls"`
	ALPN         []string `json:"alpn,omitempty"`
	CertLocation string   `json:"cert_location"`
	CertFile     string   `json:"cert_file"`
	KeyFile      string   `json:"key_file"`
	CertPEM      string   `json:"cert_pem,omitempty"`
	KeyPEM       string   `json:"key_pem,omitempty"`
	Routes       []Route  `json:"routes"`
}
type Config struct {
	TrafficLimits map[string]float64 `json:"traffic_limits,omitempty"`
	Revision      string             `json:"revision"`
	Listeners     []Listener         `json:"listeners"`
	Backends      []Backend          `json:"backends"`
}
type certificateRoute struct {
	names []string
	cert  tls.Certificate
	alpn  []string
}
type Group struct {
	Listener
	certificates []certificateRoute
}
type Snapshot struct {
	Config   Config
	Groups   map[string]*Group
	Backends map[string]Backend
}
type targetState struct {
	Active    atomic.Int64
	Total     atomic.Int64
	BytesIn   atomic.Int64
	BytesOut  atomic.Int64
	mu        sync.RWMutex
	Healthy   bool
	Ping      float64
	Load      float64
	LoadValid bool
	Probed    bool
}
type binding struct {
	mu        sync.Mutex
	key       string
	mode      string
	encrypted bool
	tcp       net.Listener
	udp       *net.UDPConn
	accepting atomic.Bool
	sessions  sync.Map
	count     atomic.Int64
}
type Engine struct {
	shapers    sync.Map
	current    atomic.Pointer[Snapshot]
	mu         sync.Mutex
	bindings   map[string]*binding
	states     sync.Map
	counters   sync.Map
	pinned     sync.Map
	total      atomic.Int64
	active     atomic.Int64
	in         atomic.Int64
	out        atomic.Int64
	errors     atomic.Int64
	started    time.Time
	path       string
	transport  *http.Transport
	transports sync.Map
}

func newEngine(path string) *Engine {
	e := &Engine{bindings: map[string]*binding{}, started: time.Now(), path: path, transport: &http.Transport{Proxy: nil, MaxIdleConns: 4096, MaxIdleConnsPerHost: 256, IdleConnTimeout: 90 * time.Second, ResponseHeaderTimeout: 30 * time.Second, TLSHandshakeTimeout: 10 * time.Second, ForceAttemptHTTP2: true}}
	e.current.Store(&Snapshot{Groups: map[string]*Group{}, Backends: map[string]Backend{}})
	return e
}
func bindingKey(l Listener) string       { return l.Protocol + "|" + l.Bind }
func stateKey(b string, t Target) string { return b + "|" + t.ID + "|" + t.Address }
func (e *Engine) state(b string, t Target) *targetState {
	key := stateKey(b, t)
	if v, ok := e.states.Load(key); ok {
		return v.(*targetState)
	}
	v, _ := e.states.LoadOrStore(key, &targetState{Healthy: true})
	return v.(*targetState)
}
func validate(c Config) (*Snapshot, error) {
	limits := make(map[string]float64, len(c.TrafficLimits))
	for group, mbps := range c.TrafficLimits {
		if group == "" || len(group) > 128 || math.IsNaN(mbps) || math.IsInf(mbps, 0) || mbps < 0 || (mbps > 0 && mbps < 0.01) || mbps > 1_000_000 {
			return nil, errors.New("invalid traffic limit")
		}
		limits[group] = mbps
	}
	c.TrafficLimits = limits
	for _, listener := range c.Listeners {
		for _, route := range listener.Routes {
			if route.RateGroup != "" {
				if _, ok := limits[route.RateGroup]; !ok {
					return nil, errors.New("route traffic group is missing")
				}
			}
		}
	}
	s := &Snapshot{Config: c, Groups: map[string]*Group{}, Backends: map[string]Backend{}}
	for _, b := range c.Backends {
		if b.ID == "" || len(b.Targets) == 0 {
			return nil, errors.New("backend requires ID and targets")
		}
		if _, ok := s.Backends[b.ID]; ok {
			return nil, errors.New("duplicate backend ID")
		}
		switch b.Algorithm {
		case "round-robin", "least-con", "least-load", "least-ping", "ip-hash", "first-alive":
		default:
			return nil, errors.New("unknown algorithm")
		}
		if b.Algorithm == "ip-hash" && b.HashTTL < 1 {
			return nil, errors.New("hash TTL must be positive")
		}
		ids := map[string]bool{}
		for _, t := range b.Targets {
			if t.ProxyProtocol != "" && t.ProxyProtocol != "none" && t.ProxyProtocol != "v1" && t.ProxyProtocol != "v2" {
				return nil, errors.New("unknown PROXY protocol")
			}
			if _, _, err := net.SplitHostPort(t.Address); err != nil {
				return nil, err
			}
			if t.Weight < 1 || t.Weight > 10000 || t.ID == "" || ids[t.ID] {
				return nil, errors.New("invalid target ID/weight")
			}
			ids[t.ID] = true
		}
		s.Backends[b.ID] = b
	}
	for _, l := range c.Listeners {
		if len(l.ALPN) == 0 {
			l.ALPN = []string{"http/1.1"}
		}
		seenALPN := map[string]bool{}
		for _, p := range l.ALPN {
			if (p != "http/1.1" && p != "h2") || seenALPN[p] {
				return nil, errors.New("invalid listener ALPN")
			}
			seenALPN[p] = true
		}
		l.CertFile = strings.TrimSpace(l.CertFile)
		l.KeyFile = strings.TrimSpace(l.KeyFile)
		l.Routes = append([]Route(nil), l.Routes...)
		for i := range l.Routes {
			r := &l.Routes[i]
			if r.Scheme == "" {
				r.Scheme = "http"
			}
			if r.ALPN == "" {
				r.ALPN = "auto"
			}
			if r.Scheme != "http" && r.Scheme != "https" {
				return nil, errors.New("invalid backend scheme")
			}
			if r.ALPN != "auto" && r.ALPN != "h1" && r.ALPN != "h2" {
				return nil, errors.New("invalid backend ALPN")
			}
			allowed := map[string]bool{}
			for _, protocol := range r.AllowedALPN {
				if (protocol != "h1" && protocol != "h2") || allowed[protocol] {
					return nil, errors.New("invalid delegated ALPN policy")
				}
				allowed[protocol] = true
			}
			if len(r.AllowedALPN) == 1 && r.ALPN == "auto" {
				r.ALPN = r.AllowedALPN[0]
			}
			if len(allowed) > 0 && ((r.ALPN != "auto" && !allowed[r.ALPN]) || l.Mode != "l7-http") {
				return nil, errors.New("backend ALPN violates channel policy")
			}
			if l.Mode != "l7-http" && (r.Scheme != "http" || r.ALPN != "auto" || r.Path != "" || len(r.Headers) > 0 || r.TLSServerName != "" || (r.TLSVerify != nil && !*r.TLSVerify)) {
				return nil, errors.New("HTTP settings require L7")
			}
		}
		if _, _, err := net.SplitHostPort(l.Bind); err != nil {
			return nil, err
		}
		if l.Protocol != "tcp" && l.Protocol != "udp" {
			return nil, errors.New("invalid protocol")
		}
		switch l.Mode {
		case "l4-port", "l4-sni", "l7-http":
		default:
			return nil, errors.New("invalid mode")
		}
		if l.Protocol == "udp" && l.Mode != "l4-port" {
			return nil, errors.New("UDP has no TLS SNI; use L4 Port")
		}
		if l.TLS && l.Mode != "l7-http" {
			return nil, errors.New("TLS termination requires L7")
		}
		if len(l.Routes) == 0 || (l.Mode == "l4-port" && len(l.Routes) != 1) {
			return nil, errors.New("invalid route count")
		}
		for _, r := range l.Routes {
			if _, ok := s.Backends[r.BackendID]; !ok {
				return nil, fmt.Errorf("backend %s missing", r.BackendID)
			}
			for _, target := range s.Backends[r.BackendID].Targets {
				if target.ProxyProtocol != "" && target.ProxyProtocol != "none" && (l.Protocol != "tcp" || l.Mode == "l7-http") {
					return nil, errors.New("PROXY protocol requires L4 TCP")
				}
			}
		}
		key := bindingKey(l)
		g, exists := s.Groups[key]
		if exists {
			if g.Mode != l.Mode || g.TLS != l.TLS || l.Mode == "l4-port" {
				return nil, errors.New("conflicting listeners on " + l.Bind)
			}
			g.Routes = append(g.Routes, l.Routes...)
		} else {
			copy := l
			copy.Routes = append([]Route(nil), l.Routes...)
			g = &Group{Listener: copy}
			s.Groups[key] = g
		}
		if l.TLS {
			var cert tls.Certificate
			var err error
			if l.CertLocation == "panel" {
				cert, err = tls.X509KeyPair([]byte(l.CertPEM), []byte(l.KeyPEM))
			} else {
				cert, err = tls.LoadX509KeyPair(l.CertFile, l.KeyFile)
			}
			if err != nil {
				return nil, fmt.Errorf("TLS %s: %w", l.Name, err)
			}
			names := []string{}
			for _, r := range l.Routes {
				names = append(names, r.SNI)
			}
			g.certificates = append(g.certificates, certificateRoute{names, cert, append([]string(nil), l.ALPN...)})
		}
	}
	return s, nil
}

// Prepare every new socket and certificate before publishing the immutable snapshot.
// Existing accepted TCP connections and UDP mappings keep their selected target.
func (e *Engine) apply(c Config, persist bool) error {
	e.mu.Lock()
	defer e.mu.Unlock()
	s, err := validate(c)
	if err != nil {
		return err
	}
	staged := map[string]*binding{}
	rollback := func() {
		for _, b := range staged {
			if b.tcp != nil {
				_ = b.tcp.Close()
			}
			if b.udp != nil {
				_ = b.udp.Close()
			}
		}
	}
	for key, g := range s.Groups {
		if old, ok := e.bindings[key]; ok {
			if old.mode != g.Mode || old.encrypted != g.TLS {
				rollback()
				return errors.New("changing mode or TLS on a bound port requires a new port or removal first")
			}
			continue
		}
		b := &binding{key: key, mode: g.Mode, encrypted: g.TLS}
		b.accepting.Store(true)
		if g.Protocol == "tcp" {
			b.tcp, err = net.Listen("tcp", g.Bind)
		} else {
			var addr *net.UDPAddr
			addr, err = net.ResolveUDPAddr("udp", g.Bind)
			if err == nil {
				b.udp, err = net.ListenUDP("udp", addr)
			}
		}
		if err != nil {
			rollback()
			return fmt.Errorf("bind %s: %w", g.Bind, err)
		}
		staged[key] = b
	}
	if persist {
		data, _ := json.MarshalIndent(c, "", "  ")
		if err = os.WriteFile(e.path+".tmp", data, 0600); err == nil {
			err = os.Rename(e.path+".tmp", e.path)
		}
		if err != nil {
			rollback()
			return err
		}
	}
	for group, mbps := range s.Config.TrafficLimits {
		shaper := e.shaper(group)
		shaper.incoming.set(mbps)
		shaper.outgoing.set(mbps)
	}
	e.current.Store(s)
	for key, b := range e.bindings {
		if _, ok := s.Groups[key]; !ok {
			b.mu.Lock()
			b.accepting.Store(false)
			if b.tcp != nil {
				_ = b.tcp.Close()
			}
			if b.udp != nil && b.count.Load() == 0 {
				_ = b.udp.Close()
			}
			delete(e.bindings, key)
			b.mu.Unlock()
		}
	}
	for key, b := range staged {
		e.bindings[key] = b
		if b.udp != nil {
			go e.serveUDP(b)
		} else if b.mode == "l7-http" {
			go e.serveHTTP(b)
		} else {
			go e.serveTCP(b)
		}
	}
	return nil
}

func clientIP(remote string) string {
	h, _, err := net.SplitHostPort(remote)
	if err == nil {
		return h
	}
	return remote
}
func matchesName(pattern, value string) bool {
	if strings.ContainsAny(pattern, ",; \n\r\t") {
		parts := strings.FieldsFunc(pattern, func(r rune) bool { return r == ',' || r == ';' || r == ' ' || r == '\n' || r == '\r' || r == '\t' })
		for _, part := range parts {
			if matchesName(part, value) {
				return true
			}
		}
		return len(parts) == 0
	}
	pattern = strings.ToLower(strings.TrimSuffix(pattern, "."))
	value = strings.ToLower(strings.TrimSuffix(value, "."))
	if pattern == "" || pattern == "*" {
		return true
	}
	if strings.HasPrefix(pattern, "*.") {
		suffix := pattern[1:]
		return strings.HasSuffix(value, suffix) && len(value) > len(suffix)
	}
	return pattern == value
}
func matchRoute(g *Group, sni string, r *http.Request) (Route, bool) {
	for _, route := range g.Routes {
		if !matchesName(route.SNI, sni) {
			continue
		}
		if r != nil {
			if route.Path != "" && !strings.HasPrefix(r.URL.Path, route.Path) {
				continue
			}
			ok := true
			for k, v := range route.Headers {
				if r.Header.Get(k) != v {
					ok = false
					break
				}
			}
			if !ok {
				continue
			}
		}
		return route, true
	}
	return Route{}, false
}
func selectRoute(g *Group, sni string, r *http.Request) (string, bool) {
	route, ok := matchRoute(g, sni, r)
	return route.BackendID, ok
}

// A reservation is made under a per-pool lock, so concurrent least-con choices
// observe each other. The target state outlives config changes and open sessions.
func (e *Engine) choose(s *Snapshot, id, ip, proto string) (Target, *targetState, error) {
	b, ok := s.Backends[id]
	if !ok {
		return Target{}, nil, errors.New("backend missing")
	}
	lockValue, _ := e.counters.LoadOrStore("lock|"+id, &sync.Mutex{})
	lock := lockValue.(*sync.Mutex)
	lock.Lock()
	defer lock.Unlock()
	type candidate struct {
		t          Target
		s          *targetState
		ping, load float64
		loadValid  bool
	}
	candidates := make([]candidate, 0, len(b.Targets))
	total := uint64(0)
	for _, t := range b.Targets {
		if !t.Enabled {
			continue
		}
		st := e.state(id, t)
		st.mu.RLock()
		healthy, ping, load, valid := st.Healthy, st.Ping, st.Load, st.LoadValid
		st.mu.RUnlock()
		if proto == "tcp" && !healthy {
			continue
		}
		candidates = append(candidates, candidate{t, st, ping, load, valid})
		total += uint64(t.Weight)
	}
	if len(candidates) == 0 {
		return Target{}, nil, errors.New("no healthy targets")
	}
	index := 0
	allLoadsValid := true
	for _, c := range candidates {
		if !c.loadValid {
			allLoadsValid = false
			break
		}
	}
	switch b.Algorithm {
	case "first-alive":
		// Candidates retain configured order; healthy standbys take over only
		// when every target before them is unavailable.
		index = 0
	case "round-robin", "ip-hash":
		var n uint64
		if b.Algorithm == "ip-hash" {
			sum := sha256.Sum256([]byte(fmt.Sprintf("%s|%s|%d", id, ip, time.Now().Unix()/max(b.HashTTL, 1))))
			for _, v := range sum[:8] {
				n = n<<8 | uint64(v)
			}
		} else {
			v, _ := e.counters.LoadOrStore("rr|"+id, &atomic.Uint64{})
			n = v.(*atomic.Uint64).Add(1) - 1
		}
		slot := n % total
		for i, c := range candidates {
			if slot < uint64(c.t.Weight) {
				index = i
				break
			}
			slot -= uint64(c.t.Weight)
		}
	default:
		score := func(c candidate) float64 {
			w := float64(c.t.Weight)
			switch b.Algorithm {
			case "least-ping":
				return c.ping / w
			case "least-load":
				if allLoadsValid {
					return c.load / w
				}
				return float64(c.s.Active.Load()) / w
			default:
				return float64(c.s.Active.Load()) / w
			}
		}
		// Rotate ties to avoid starving identical idle targets.
		v, _ := e.counters.LoadOrStore("tie|"+id, &atomic.Uint64{})
		start := int(v.(*atomic.Uint64).Add(1)-1) % len(candidates)
		index = start
		for offset := 1; offset < len(candidates); offset++ {
			i := (start + offset) % len(candidates)
			if score(candidates[i]) < score(candidates[index]) {
				index = i
			}
		}
	}
	c := candidates[index]
	c.s.Active.Add(1)
	c.s.Total.Add(1)
	e.active.Add(1)
	e.total.Add(1)
	return c.t, c.s, nil
}
func (e *Engine) release(s *targetState) { s.Active.Add(-1); e.active.Add(-1) }

func (e *Engine) probe(ctx context.Context) {
	client := &http.Client{Timeout: 2 * time.Second, Transport: &http.Transport{Proxy: nil, MaxIdleConns: 64, IdleConnTimeout: 30 * time.Second}}
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	for {
		snapshot := e.current.Load()
		sem := make(chan struct{}, 32)
		var wg sync.WaitGroup
		for id, b := range snapshot.Backends {
			for _, t := range b.Targets {
				if !t.Enabled {
					continue
				}
				sem <- struct{}{}
				wg.Add(1)
				go func(id string, t Target) {
					defer wg.Done()
					defer func() { <-sem }()
					st := e.state(id, t)
					start := time.Now()
					conn, err := net.DialTimeout("tcp", t.Address, 2*time.Second)
					if conn != nil {
						_ = conn.Close()
					}
					ping := float64(time.Since(start).Microseconds()) / 1000
					load := 0.0
					valid := false
					if t.LoadURL != "" {
						req, _ := http.NewRequestWithContext(ctx, "GET", t.LoadURL, nil)
						if req != nil {
							res, err := client.Do(req)
							if err == nil {
								var payload struct {
									Load float64 `json:"load"`
								}
								if res.StatusCode == 200 && json.NewDecoder(http.MaxBytesReader(nil, res.Body, 4096)).Decode(&payload) == nil && payload.Load >= 0 {
									load = payload.Load
									valid = true
								}
								_ = res.Body.Close()
							}
						}
					}
					st.mu.Lock()
					st.Probed = true
					st.Healthy = err == nil
					st.Ping = ping
					st.Load = load
					st.LoadValid = valid
					st.mu.Unlock()
				}(id, t)
			}
		}
		wg.Wait()
		select {
		case <-ctx.Done():
			client.CloseIdleConnections()
			return
		case <-ticker.C:
		}
	}
}

func (e *Engine) status() map[string]any {
	snapshot := e.current.Load()
	targets := map[string]any{}
	for id, b := range snapshot.Backends {
		for _, t := range b.Targets {
			st := e.state(id, t)
			st.mu.RLock()
			targets[stateKey(id, t)] = map[string]any{"backend_id": id, "target_id": t.ID, "address": t.Address, "active": st.Active.Load(), "total": st.Total.Load(), "bytes_in": st.BytesIn.Load(), "bytes_out": st.BytesOut.Load(), "healthy": st.Healthy, "probed": st.Probed, "ping_ms": st.Ping, "load": st.Load, "load_valid": st.LoadValid}
			st.mu.RUnlock()
		}
	}
	var memory runtime.MemStats
	runtime.ReadMemStats(&memory)
	return map[string]any{"revision": snapshot.Config.Revision, "uptime": time.Since(e.started).Seconds(), "active": e.active.Load(), "total": e.total.Load(), "bytes_in": e.in.Load(), "bytes_out": e.out.Load(), "errors": e.errors.Load(), "listeners": len(snapshot.Groups), "targets": targets, "memory": memory.Alloc, "goroutines": runtime.NumGoroutine(), "version": "0.4.0"}
}

func bootstrap(dir, ip string, extraIPs ...string) (tls.Certificate, string, string, error) {
	ips := []net.IP{}
	seen := map[string]bool{}
	for _, value := range append([]string{ip, "127.0.0.1"}, extraIPs...) {
		parsed := net.ParseIP(strings.TrimSpace(value))
		if parsed == nil {
			return tls.Certificate{}, "", "", fmt.Errorf("invalid certificate IP: %q", value)
		}
		if !seen[parsed.String()] {
			ips = append(ips, parsed)
			seen[parsed.String()] = true
		}
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		return tls.Certificate{}, "", "", err
	}
	certPath, keyPath := filepath.Join(dir, "api-cert.pem"), filepath.Join(dir, "api-key.pem")
	if _, err := os.Stat(certPath); os.IsNotExist(err) {
		parsed := net.ParseIP(ip)
		if parsed == nil {
			return tls.Certificate{}, "", "", errors.New("--ip must be an IP address")
		}
		key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		if err != nil {
			return tls.Certificate{}, "", "", err
		}
		serial, _ := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 128))
		template := &x509.Certificate{SerialNumber: serial, Subject: pkix.Name{CommonName: "Vexus Node " + ip}, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().AddDate(5, 0, 0), IPAddresses: ips, IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageDigitalSignature | x509.KeyUsageCertSign, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}
		der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
		if err != nil {
			return tls.Certificate{}, "", "", err
		}
		private, _ := x509.MarshalPKCS8PrivateKey(key)
		if err = os.WriteFile(certPath, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), 0644); err != nil {
			return tls.Certificate{}, "", "", err
		}
		if err = os.WriteFile(keyPath, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: private}), 0600); err != nil {
			return tls.Certificate{}, "", "", err
		}
	}
	cert, err := tls.LoadX509KeyPair(certPath, keyPath)
	if err != nil {
		return tls.Certificate{}, "", "", err
	}
	leaf, err := x509.ParseCertificate(cert.Certificate[0])
	if err != nil {
		return cert, "", "", err
	}
	for _, address := range ips {
		if err = leaf.VerifyHostname(address.String()); err != nil {
			return cert, "", "", fmt.Errorf("existing API certificate does not cover IP %s; renew the API certificate and update its PEM in the panel: %w", address, err)
		}
	}
	tokenPath := filepath.Join(dir, "api-token.txt")
	tokenData, err := os.ReadFile(tokenPath)
	if os.IsNotExist(err) {
		raw := make([]byte, 32)
		_, err = rand.Read(raw)
		if err != nil {
			return cert, "", "", err
		}
		tokenData = []byte(hex.EncodeToString(raw))
		err = os.WriteFile(tokenPath, tokenData, 0600)
	}
	if err != nil {
		return cert, "", "", err
	}
	certData, err := os.ReadFile(certPath)
	return cert, strings.TrimSpace(string(tokenData)), string(certData), err
}

func main() {
	ip := flag.String("ip", "127.0.0.1", "Server IP to put in the self-signed certificate SAN")
	extraIPs := flag.String("extra-ips", "", "Additional IP SANs, separated by commas")
	initOnly := flag.Bool("init-only", false, "Create/validate certificate and credentials, then exit without starting listeners")
	listen := flag.String("listen", "0.0.0.0:9443", "HTTPS management API")
	dir := flag.String("data", "data", "Persistent private data directory")
	flag.Parse()
	additional := []string{}
	if strings.TrimSpace(*extraIPs) != "" {
		additional = strings.Split(*extraIPs, ",")
	}
	cert, token, certPEM, err := bootstrap(*dir, *ip, additional...)
	if err != nil {
		log.Fatal(err)
	}
	connection := map[string]any{"address": *ip, "extra_ips": additional, "api_key": token, "certificate": certPEM, "listen": *listen}
	raw, _ := json.MarshalIndent(connection, "", "  ")
	if err = os.WriteFile(filepath.Join(*dir, "connection.json"), raw, 0600); err != nil {
		log.Fatal(err)
	}
	if *initOnly {
		log.Print("Node credentials initialized and certificate IP SANs verified")
		return
	}
	e := newEngine(filepath.Join(*dir, "config.json"))
	if data, err := os.ReadFile(e.path); err == nil {
		var config Config
		if err = json.Unmarshal(data, &config); err != nil {
			log.Fatal(err)
		}
		if err = e.apply(config, false); err != nil {
			log.Fatal(err)
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go e.probe(ctx)
	mux := http.NewServeMux()
	mux.HandleFunc("GET /v1/status", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(e.status())
	})
	mux.HandleFunc("PUT /v1/config", func(w http.ResponseWriter, r *http.Request) {
		var config Config
		dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8<<20))
		if err := dec.Decode(&config); err != nil {
			http.Error(w, err.Error(), 400)
			return
		}
		if err := e.apply(config, true); err != nil {
			http.Error(w, err.Error(), 422)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "revision": config.Revision})
	})
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		provided := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
		if subtle.ConstantTimeCompare([]byte(provided), []byte(token)) != 1 {
			http.Error(w, "unauthorized", 401)
			return
		}
		mux.ServeHTTP(w, r)
	})
	server := &http.Server{Addr: *listen, Handler: handler, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 30 * time.Second, WriteTimeout: 30 * time.Second, IdleTimeout: 60 * time.Second, MaxHeaderBytes: 32 << 10, TLSConfig: &tls.Config{Certificates: []tls.Certificate{cert}, MinVersion: tls.VersionTLS12}}
	log.Printf("Vexus node HTTPS API on %s. Connection settings saved to %s", *listen, filepath.Join(*dir, "connection.json"))
	log.Fatal(server.ListenAndServeTLS("", ""))
}
