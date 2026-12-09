package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/sha1"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"sync"
	"time"
)

// A deliberately small RFC 6455 client (std lib only: no dependency to pin or audit). It does what the ATLAS browser does and
// nothing more: text and binary messages, masked client frames, ping answered with pong, close. No extensions, no compression.
const wsGUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

type wsMsg struct {
	Binary bool
	Data   []byte
}

type wsConn struct {
	c    net.Conn
	br   *bufio.Reader
	wmu  sync.Mutex
	wbuf []byte
}

var errWSClosed = errors.New("websocket closed")

// dialWS connects to target (http/https/ws/wss) at path, sends the given headers, and returns after the 101 reply.
func dialWS(ctx context.Context, target *url.URL, path string, hdr http.Header) (*wsConn, error) {
	host := target.Host
	secure := target.Scheme == "https" || target.Scheme == "wss"
	if target.Port() == "" {
		if secure {
			host += ":443"
		} else {
			host += ":80"
		}
	}
	d := net.Dialer{Timeout: 10 * time.Second}
	var c net.Conn
	var err error
	if secure {
		c, err = (&tls.Dialer{NetDialer: &d, Config: &tls.Config{ServerName: target.Hostname(), MinVersion: tls.VersionTLS12}}).DialContext(ctx, "tcp", host)
	} else {
		c, err = d.DialContext(ctx, "tcp", host)
	}
	if err != nil {
		return nil, err
	}
	keyRaw := make([]byte, 16)
	_, _ = rand.Read(keyRaw)
	key := base64.StdEncoding.EncodeToString(keyRaw)
	req := fmt.Sprintf("GET %s HTTP/1.1\r\nHost: %s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n", path, target.Host, key)
	for k, vs := range hdr {
		for _, v := range vs {
			req += k + ": " + v + "\r\n"
		}
	}
	req += "\r\n"
	_ = c.SetDeadline(time.Now().Add(10 * time.Second))
	if _, err = c.Write([]byte(req)); err != nil {
		c.Close()
		return nil, err
	}
	br := bufio.NewReaderSize(c, 4096)
	resp, err := http.ReadResponse(br, &http.Request{Method: "GET"})
	if err != nil {
		c.Close()
		return nil, err
	}
	if resp.StatusCode != 101 {
		io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		c.Close()
		return nil, &wsRefused{Status: resp.StatusCode}
	}
	sum := sha1.Sum([]byte(key + wsGUID))
	if resp.Header.Get("Sec-WebSocket-Accept") != base64.StdEncoding.EncodeToString(sum[:]) {
		c.Close()
		return nil, errors.New("bad Sec-WebSocket-Accept")
	}
	_ = c.SetDeadline(time.Time{})
	return &wsConn{c: c, br: br}, nil
}

type wsRefused struct{ Status int }

func (e *wsRefused) Error() string {
	return fmt.Sprintf("websocket upgrade refused: HTTP %d", e.Status)
}

func (w *wsConn) writeFrame(op byte, payload []byte) error {
	w.wmu.Lock()
	defer w.wmu.Unlock()
	n := len(payload)
	need := 14 + n
	if cap(w.wbuf) < need {
		w.wbuf = make([]byte, need)
	}
	b := w.wbuf[:0]
	b = append(b, 0x80|op)
	switch {
	case n < 126:
		b = append(b, 0x80|byte(n))
	case n < 65536:
		b = append(b, 0x80|126, byte(n>>8), byte(n))
	default:
		b = append(b, 0x80|127)
		b = binary.BigEndian.AppendUint64(b, uint64(n))
	}
	var mask [4]byte
	_, _ = rand.Read(mask[:])
	b = append(b, mask[:]...)
	start := len(b)
	b = append(b, payload...)
	for i := 0; i < n; i++ {
		b[start+i] ^= mask[i&3]
	}
	_ = w.c.SetWriteDeadline(time.Now().Add(15 * time.Second))
	_, err := w.c.Write(b)
	return err
}

func (w *wsConn) SendText(s string) error   { return w.writeFrame(1, []byte(s)) }
func (w *wsConn) SendBinary(b []byte) error { return w.writeFrame(2, b) }
func (w *wsConn) Close()                    { _ = w.writeFrame(8, []byte{0x03, 0xE8}); w.c.Close() }
func (w *wsConn) Abort()                    { w.c.Close() }

// Read returns the next data message. Control frames are handled here. io.EOF or errWSClosed means the peer is gone.
func (w *wsConn) Read() (wsMsg, error) {
	var frag []byte
	var fragBin bool
	for {
		var h [2]byte
		if _, err := io.ReadFull(w.br, h[:]); err != nil {
			return wsMsg{}, err
		}
		fin, op, masked, n := h[0]&0x80 != 0, h[0]&15, h[1]&0x80 != 0, uint64(h[1]&127)
		switch n {
		case 126:
			var e [2]byte
			if _, err := io.ReadFull(w.br, e[:]); err != nil {
				return wsMsg{}, err
			}
			n = uint64(binary.BigEndian.Uint16(e[:]))
		case 127:
			var e [8]byte
			if _, err := io.ReadFull(w.br, e[:]); err != nil {
				return wsMsg{}, err
			}
			n = binary.BigEndian.Uint64(e[:])
		}
		if n > 1<<22 {
			return wsMsg{}, errors.New("frame too large")
		}
		var mask [4]byte
		if masked {
			if _, err := io.ReadFull(w.br, mask[:]); err != nil {
				return wsMsg{}, err
			}
		}
		p := make([]byte, n)
		if _, err := io.ReadFull(w.br, p); err != nil {
			return wsMsg{}, err
		}
		if masked {
			for i := range p {
				p[i] ^= mask[i&3]
			}
		}
		switch op {
		case 8:
			return wsMsg{}, errWSClosed
		case 9:
			_ = w.writeFrame(10, p)
			continue
		case 10:
			continue
		case 0:
			frag = append(frag, p...)
			if fin {
				return wsMsg{Binary: fragBin, Data: frag}, nil
			}
		case 1, 2:
			if fin {
				return wsMsg{Binary: op == 2, Data: p}, nil
			}
			frag, fragBin = append(frag[:0], p...), op == 2
		}
	}
}
