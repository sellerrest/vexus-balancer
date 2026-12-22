package main

import (
	"bytes"
	"context"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"
)

func TestSharedShaperIndependentDirectionsAndCancellation(t *testing.T) {
	e := testEngine(t)
	s := e.shaper("client-channel")
	if e.shaper("client-channel") != s || e.shaper("") != nil {
		t.Fatal("groups are not shared/isolated")
	}
	s.incoming.set(1)
	s.outgoing.set(0)
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	start := time.Now()
	var wg sync.WaitGroup
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := s.incoming.wait(ctx, 32<<10); err != nil {
				t.Error(err)
			}
		}()
	}
	if err := s.outgoing.wait(ctx, 1<<20); err != nil {
		t.Fatal(err)
	}
	if time.Since(start) > 200*time.Millisecond {
		t.Fatal("incoming limit throttled outgoing direction")
	}
	wg.Wait()
	if time.Since(start) < 450*time.Millisecond {
		t.Fatal("concurrent sessions bypassed shared limit")
	}
	s.incoming.set(0.01)
	waiting := make(chan error, 1)
	go func() { waiting <- s.incoming.wait(ctx, 32<<10) }()
	s.incoming.set(0)
	select {
	case err := <-waiting:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(time.Second):
		t.Fatal("limit update did not wake waiter")
	}
	canceled, stop := context.WithCancel(context.Background())
	stop()
	if s.incoming.wait(canceled, 1) == nil {
		t.Fatal("cancellation ignored")
	}
}

func TestTCPShaperUpdatesOnExistingSession(t *testing.T) {
	e := testEngine(t)
	bind := address(t)
	l := listener(bind, "l4-port", "tcp", "pool")
	l.Routes[0].RateGroup = "client"
	cfg := Config{TrafficLimits: map[string]float64{"client": 0}, Backends: []Backend{backend("pool", tcpEcho(t, ""))}, Listeners: []Listener{l}}
	apply(t, e, cfg)
	conn, err := net.Dial("tcp", bind)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	exchange(t, conn, "")
	cfg.TrafficLimits["client"] = 1
	apply(t, e, cfg)
	payload := append(bytes.Repeat([]byte("x"), 64<<10), '\n')
	conn.SetDeadline(time.Now().Add(5 * time.Second))
	start := time.Now()
	go conn.Write(payload)
	response := make([]byte, len(payload))
	if _, err = io.ReadFull(conn, response); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(response, payload) {
		t.Fatal("payload changed")
	}
	if time.Since(start) < 700*time.Millisecond {
		t.Fatal("existing connection bypassed new limit")
	}
	cfg.TrafficLimits["client"] = 0
	apply(t, e, cfg)
	exchange(t, conn, "")
	occupied, err := net.Listen("tcp", address(t))
	if err != nil {
		t.Fatal(err)
	}
	defer occupied.Close()
	cfg.TrafficLimits["client"] = 10
	cfg.Listeners = append(cfg.Listeners, listener(occupied.Addr().String(), "l4-port", "tcp", "pool"))
	if e.apply(cfg, false) == nil {
		t.Fatal("invalid bind accepted")
	}
	if e.shaper("client").incoming.rate != 0 {
		t.Fatal("failed configuration changed active limit")
	}
}

func TestUDPShaperPreservesLargeDatagram(t *testing.T) {
	e := testEngine(t)
	bind := address(t)
	l := listener(bind, "l4-port", "udp", "pool")
	l.Routes[0].RateGroup = "client"
	apply(t, e, Config{TrafficLimits: map[string]float64{"client": 1}, Backends: []Backend{backend("pool", udpEcho(t, ""))}, Listeners: []Listener{l}})
	conn, err := net.Dial("udp", bind)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	conn.SetDeadline(time.Now().Add(5 * time.Second))
	payload := bytes.Repeat([]byte("x"), 50_000)
	start := time.Now()
	if _, err = conn.Write(payload); err != nil {
		t.Fatal(err)
	}
	response := make([]byte, 65535)
	n, err := conn.Read(response)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(response[:n], payload) {
		t.Fatalf("datagram truncated or split: %d", n)
	}
	if time.Since(start) < 500*time.Millisecond {
		t.Fatal("UDP bypassed shaping")
	}
}

func TestHTTPShaperUsesSharedWireTransport(t *testing.T) {
	payload := bytes.Repeat([]byte("x"), 64<<10)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write(payload) }))
	defer upstream.Close()
	e := testEngine(t)
	bind := address(t)
	l := listener(bind, "l7-http", "tcp", "pool")
	l.Routes[0].RateGroup = "client"
	apply(t, e, Config{TrafficLimits: map[string]float64{"client": 1}, Backends: []Backend{backend("pool", upstream.Listener.Addr().String())}, Listeners: []Listener{l}})
	client := &http.Client{Timeout: 5 * time.Second}
	defer client.CloseIdleConnections()
	start := time.Now()
	resp, err := client.Get("http://" + bind)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil || !bytes.Equal(body, payload) {
		t.Fatalf("HTTP failed: %v", err)
	}
	if time.Since(start) < 350*time.Millisecond {
		t.Fatal("HTTP bypassed shaping")
	}
}
