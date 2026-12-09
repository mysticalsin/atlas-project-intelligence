package main

import (
	"math/rand"
	"sort"
	"sync"
	"testing"
	"time"
)

func TestBucketRoundTrip(t *testing.T) {
	prev := -1
	for _, v := range []uint64{0, 1, 127, 128, 129, 255, 256, 1000, 65535, 65536, 1 << 20, 123456789, 1 << 39} {
		i := bucketOf(v)
		if i < prev {
			t.Fatalf("bucket index went backwards at %d", v)
		}
		prev = i
		if lo, hi := bucketLow(i), bucketHigh(i); v < lo || v > hi {
			t.Fatalf("value %d outside its bucket [%d,%d]", v, lo, hi)
		}
	}
}

func TestQuantilesWithinTwoPercent(t *testing.T) {
	r := rand.New(rand.NewSource(7))
	var h Hist
	vals := make([]time.Duration, 0, 100000)
	for i := 0; i < 100000; i++ {
		d := time.Duration(r.ExpFloat64()*20000+50) * time.Microsecond // long-tailed
		vals = append(vals, d)
		h.Record(d)
	}
	sort.Slice(vals, func(i, j int) bool { return vals[i] < vals[j] })
	for _, q := range []float64{0.5, 0.95, 0.99, 0.999} {
		exact := vals[int(q*float64(len(vals)))-1]
		got := h.Quantile(q)
		if got < exact || float64(got) > float64(exact)*1.02+float64(time.Microsecond) {
			t.Fatalf("q=%v exact=%v got=%v (must be >= exact and within about 2 percent)", q, exact, got)
		}
	}
	if want := vals[len(vals)-1] / time.Microsecond * time.Microsecond; h.Max() != want {
		t.Fatalf("max must be exact: %v vs %v", h.Max(), want)
	}
	if h.Count() != 100000 {
		t.Fatalf("count %d", h.Count())
	}
}

func TestEmptyAndSingle(t *testing.T) {
	var h Hist
	if h.Quantile(0.99) != 0 || h.Max() != 0 || h.Mean() != 0 {
		t.Fatal("empty histogram must report zeros")
	}
	h.Record(5 * time.Millisecond)
	if got := h.Quantile(0.5); got != 5*time.Millisecond {
		t.Fatalf("single sample p50 %v", got)
	}
}

func TestMergeAndConcurrentRecord(t *testing.T) {
	var a, b Hist
	var wg sync.WaitGroup
	for g := 0; g < 8; g++ {
		wg.Add(1)
		go func(g int) {
			defer wg.Done()
			for i := 0; i < 5000; i++ {
				a.Record(time.Duration(g*100+i%50) * time.Microsecond)
			}
		}(g)
	}
	wg.Wait()
	b.Record(900 * time.Millisecond)
	a.Merge(&b)
	if a.Count() != 40001 || a.Max() != 900*time.Millisecond {
		t.Fatalf("merge: count=%d max=%v", a.Count(), a.Max())
	}
}
