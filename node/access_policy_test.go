package main

import (
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
)

func TestDelegatedALPNCannotBeBypassedWithWebSocket(t *testing.T) {
	var contacted atomic.Bool
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { contacted.Store(true); w.WriteHeader(200) }))
	defer upstream.Close()
	e := testEngine(t)
	bind := address(t)
	l := listener(bind, "l7-http", "tcp", "pool")
	l.Routes[0].ALPN = "h2"
	l.Routes[0].AllowedALPN = []string{"h2"}
	apply(t, e, Config{Listeners: []Listener{l}, Backends: []Backend{backend("pool", upstream.Listener.Addr().String())}})
	request, _ := http.NewRequest("GET", "http://"+bind+"/ws", nil)
	request.Header.Set("Connection", "Upgrade")
	request.Header.Set("Upgrade", "websocket")
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusForbidden || contacted.Load() {
		t.Fatal("WebSocket bypassed h2-only channel policy", response.StatusCode)
	}
}

func TestDelegatedALPNValidation(t *testing.T) {
	l := listener("127.0.0.1:8080", "l7-http", "tcp", "pool")
	l.Routes[0].AllowedALPN = []string{"h1"}
	snapshot, err := validate(Config{Listeners: []Listener{l}, Backends: []Backend{backend("pool", "127.0.0.1:8081")}})
	if err != nil {
		t.Fatal(err)
	}
	for _, g := range snapshot.Groups {
		if g.Routes[0].ALPN != "h1" {
			t.Fatal("auto must respect the only permitted protocol")
		}
	}
	for _, allowed := range [][]string{{"h3"}, {"h1", "h1"}, {"h2"}} {
		l.Routes[0].ALPN = "h1"
		l.Routes[0].AllowedALPN = allowed
		if _, err := validate(Config{Listeners: []Listener{l}, Backends: []Backend{backend("pool", "127.0.0.1:8081")}}); err == nil {
			t.Fatal("invalid policy accepted", allowed)
		}
	}
}
