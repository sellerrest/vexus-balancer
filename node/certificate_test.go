package main

import (
	"crypto/tls"
	"crypto/x509"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestCertificateMultipleIPsAndPersistence(t *testing.T) {
	dir := t.TempDir()
	cert, token, pem, err := bootstrap(dir, "192.0.2.10", "198.51.100.2", "2001:db8::10", "192.0.2.10")
	if err != nil {
		t.Fatal(err)
	}
	leaf, err := x509.ParseCertificate(cert.Certificate[0])
	if err != nil {
		t.Fatal(err)
	}
	if len(leaf.IPAddresses) != 4 {
		t.Fatalf("duplicate SANs: %v", leaf.IPAddresses)
	}
	for _, ip := range []string{"192.0.2.10", "198.51.100.2", "2001:db8::10", "127.0.0.1"} {
		if err = leaf.VerifyHostname(ip); err != nil {
			t.Fatal(err)
		}
	}
	_, againToken, againPEM, err := bootstrap(dir, "192.0.2.10", "2001:db8::10")
	if err != nil || againToken != token || againPEM != pem {
		t.Fatal("reinitialization changed existing credentials", err)
	}
	if _, _, _, err = bootstrap(dir, "192.0.2.10", "203.0.113.99"); err == nil {
		t.Fatal("missing SAN must be rejected")
	}
	data, _ := os.ReadFile(filepath.Join(dir, "api-cert.pem"))
	if string(data) != pem {
		t.Fatal("failed validation modified the certificate")
	}
}
func TestCertificateRejectsInvalidExtraIP(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "new")
	if _, _, _, err := bootstrap(dir, "127.0.0.1", "example.com"); err == nil {
		t.Fatal("DNS name accepted as an IP")
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatal("invalid IP wrote files")
	}
}
func TestCertificateAuthenticatesHTTPS(t *testing.T) {
	cert, _, pem, err := bootstrap(t.TempDir(), "127.0.0.1", "::1")
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204) }))
	server.TLS = &tls.Config{Certificates: []tls.Certificate{cert}, MinVersion: tls.VersionTLS12}
	server.StartTLS()
	defer server.Close()
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM([]byte(pem)) {
		t.Fatal("invalid PEM")
	}
	transport := &http.Transport{TLSClientConfig: &tls.Config{RootCAs: roots}}
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport}
	response, err := client.Get(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	if response.StatusCode != 204 {
		t.Fatal(response.StatusCode)
	}
}
