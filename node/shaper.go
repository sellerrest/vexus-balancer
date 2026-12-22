package main

import (
	"context"
	"io"
	"math"
	"net"
	"sync"
	"time"
)

const shapingChunk = 32 << 10

// One bucket per direction is shared by every route/session in a client channel.
// A configuration change wakes existing waiters and keeps established sockets.
type byteBucket struct {
	mu           sync.Mutex
	rate, tokens float64
	last         time.Time
	changed      chan struct{}
	turn         chan struct{}
}

func (b *byteBucket) set(mbps float64) {
	b.mu.Lock()
	defer b.mu.Unlock()
	rate := mbps * 1_000_000 / 8
	if b.changed != nil && b.rate == rate {
		return
	}
	if b.changed != nil {
		close(b.changed)
	}
	b.changed = make(chan struct{})
	if b.turn == nil {
		b.turn = make(chan struct{}, 1)
		b.turn <- struct{}{}
	}
	b.rate, b.tokens, b.last = rate, 0, time.Now()
}

func (b *byteBucket) wait(ctx context.Context, bytes int) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	b.mu.Lock()
	if b.rate == 0 {
		b.mu.Unlock()
		return nil
	}
	turn := b.turn
	b.mu.Unlock()
	// Serialize reservations rather than waking every session for each refill.
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-turn:
	}
	defer func() { turn <- struct{}{} }()
	for bytes > 0 {
		chunk := min(bytes, shapingChunk)
		for {
			if err := ctx.Err(); err != nil {
				return err
			}
			b.mu.Lock()
			if b.rate == 0 {
				b.mu.Unlock()
				return nil
			}
			now := time.Now()
			burst := math.Max(shapingChunk, b.rate*0.05)
			b.tokens = math.Min(burst, b.tokens+now.Sub(b.last).Seconds()*b.rate)
			b.last = now
			if b.tokens >= float64(chunk) {
				b.tokens -= float64(chunk)
				b.mu.Unlock()
				break
			}
			delay := time.Duration(math.Ceil((float64(chunk) - b.tokens) / b.rate * float64(time.Second)))
			changed := b.changed
			b.mu.Unlock()
			timer := time.NewTimer(max(delay, time.Microsecond))
			select {
			case <-ctx.Done():
				timer.Stop()
				return ctx.Err()
			case <-changed:
				timer.Stop()
			case <-timer.C:
			}
		}
		bytes -= chunk
	}
	return nil
}

type trafficShaper struct{ incoming, outgoing byteBucket }

func (e *Engine) shaper(group string) *trafficShaper {
	if group == "" {
		return nil
	}
	value, _ := e.shapers.LoadOrStore(group, &trafficShaper{})
	return value.(*trafficShaper)
}

type shapedConn struct {
	net.Conn
	shaper *trafficShaper
	ctx    context.Context
	cancel context.CancelFunc
}

func (e *Engine) shapeConn(conn net.Conn, group string) net.Conn {
	shaper := e.shaper(group)
	if shaper == nil {
		return conn
	}
	ctx, cancel := context.WithCancel(context.Background())
	return &shapedConn{conn, shaper, ctx, cancel}
}

func (c *shapedConn) Read(p []byte) (int, error) {
	n, err := c.Conn.Read(p[:min(len(p), shapingChunk)])
	if n > 0 {
		if waitErr := c.shaper.outgoing.wait(c.ctx, n); waitErr != nil {
			return 0, waitErr
		}
	}
	return n, err
}

func (c *shapedConn) Write(p []byte) (int, error) {
	written := 0
	for len(p) > 0 {
		chunk := min(len(p), shapingChunk)
		if err := c.shaper.incoming.wait(c.ctx, chunk); err != nil {
			return written, err
		}
		n, err := c.Conn.Write(p[:chunk])
		written += n
		p = p[n:]
		if err != nil {
			return written, err
		}
		if n != chunk {
			return written, io.ErrShortWrite
		}
	}
	return written, nil
}

func (c *shapedConn) Close() error { c.cancel(); return c.Conn.Close() }
func (c *shapedConn) CloseWrite() error {
	if conn, ok := c.Conn.(interface{ CloseWrite() error }); ok {
		return conn.CloseWrite()
	}
	return nil
}
