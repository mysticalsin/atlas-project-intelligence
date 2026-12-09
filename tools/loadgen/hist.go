package main

import (
	"math/bits"
	"sync/atomic"
	"time"
)

// Hist is a small HDR-style histogram of durations. Values are kept in microseconds in log-linear buckets: exact below 128 us,
// then 64 sub-buckets per power of two (worst-case relative error 1/64, about 1.6 percent). Recording is lock-free so thousands of
// goroutines can share one. Quantiles return the upper edge of the bucket, so they never understate a latency.
type Hist struct {
	counts [histBuckets]uint64
	n      uint64
	sum    uint64 // microseconds
	max    uint64
}

const (
	histSub     = 64
	histMaxBits = 40 // up to 2^40 us, about 12.7 days
	histBuckets = 128 + (histMaxBits-6)*histSub
)

func bucketOf(v uint64) int {
	if v < 128 {
		return int(v)
	}
	e := bits.Len64(v) - 7
	if e > histMaxBits-7 {
		return histBuckets - 1
	}
	return 128 + (e-1)*histSub + int(v>>uint(e)) - histSub
}

// bucketLow is the smallest value that lands in bucket i; bucketHigh the largest.
func bucketLow(i int) uint64 {
	if i < 128 {
		return uint64(i)
	}
	k := i - 128
	e := uint(k/histSub + 1)
	return uint64(histSub+k%histSub) << e
}
func bucketHigh(i int) uint64 {
	if i < 127 {
		return uint64(i)
	}
	if i == histBuckets-1 {
		return bucketLow(i)
	}
	return bucketLow(i+1) - 1
}

func (h *Hist) Record(d time.Duration) {
	if d < 0 {
		d = 0
	}
	v := uint64(d / time.Microsecond)
	atomic.AddUint64(&h.counts[bucketOf(v)], 1)
	atomic.AddUint64(&h.n, 1)
	atomic.AddUint64(&h.sum, v)
	for {
		m := atomic.LoadUint64(&h.max)
		if v <= m || atomic.CompareAndSwapUint64(&h.max, m, v) {
			return
		}
	}
}

func (h *Hist) Count() uint64 { return atomic.LoadUint64(&h.n) }

// Max is exact, not bucketed.
func (h *Hist) Max() time.Duration {
	return time.Duration(atomic.LoadUint64(&h.max)) * time.Microsecond
}

func (h *Hist) Mean() time.Duration {
	n := h.Count()
	if n == 0 {
		return 0
	}
	return time.Duration(atomic.LoadUint64(&h.sum)/n) * time.Microsecond
}

// Quantile returns the value at q (0..1): the upper edge of the bucket holding the q-th sample, never above the exact maximum.
func (h *Hist) Quantile(q float64) time.Duration {
	n := h.Count()
	if n == 0 {
		return 0
	}
	if q < 0 {
		q = 0
	}
	rank := uint64(q*float64(n) + 0.999999999)
	if rank < 1 {
		rank = 1
	}
	if rank > n {
		rank = n
	}
	var seen uint64
	for i := range h.counts {
		seen += atomic.LoadUint64(&h.counts[i])
		if seen >= rank {
			v := bucketHigh(i)
			if m := atomic.LoadUint64(&h.max); v > m {
				v = m
			}
			return time.Duration(v) * time.Microsecond
		}
	}
	return h.Max()
}

// Merge adds o into h (used to roll per-phase histograms up to per-operation ones).
func (h *Hist) Merge(o *Hist) {
	for i := range o.counts {
		if c := atomic.LoadUint64(&o.counts[i]); c > 0 {
			atomic.AddUint64(&h.counts[i], c)
		}
	}
	atomic.AddUint64(&h.n, o.Count())
	atomic.AddUint64(&h.sum, atomic.LoadUint64(&o.sum))
	for {
		m, om := atomic.LoadUint64(&h.max), atomic.LoadUint64(&o.max)
		if om <= m || atomic.CompareAndSwapUint64(&h.max, m, om) {
			return
		}
	}
}
