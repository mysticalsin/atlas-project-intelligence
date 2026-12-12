package main

import (
	"sync"
	"testing"
)

func TestRaisePeakKeepsTheMaximumUnderConcurrency(t *testing.T) {
	var peak int64
	var wg sync.WaitGroup
	for g := 0; g < 64; g++ {
		wg.Add(1)
		go func(g int) {
			defer wg.Done()
			for i := int64(0); i < 1000; i++ {
				raisePeak(&peak, i*64+int64(g))
			}
		}(g)
	}
	wg.Wait()
	if peak != 999*64+63 {
		t.Fatalf("peak = %d, want %d", peak, 999*64+63)
	}
	raisePeak(&peak, 5)
	if peak != 999*64+63 {
		t.Fatalf("a lower value lowered the peak to %d", peak)
	}
}
