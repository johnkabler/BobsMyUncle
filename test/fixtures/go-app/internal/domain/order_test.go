package domain

import "testing"

func TestTotal(t *testing.T) {
	o := Order{Items: []Item{{Price: 2, Qty: 3}}}
	if o.Total(false) != 6 {
		t.Fatal("total")
	}
}
