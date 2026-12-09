package domain

// Order is the aggregate root.
type Order struct {
	ID    int
	Items []Item
}

type Item struct {
	Price int
	Qty   int
}

// Total sums the items, with a bulk discount.
func (o *Order) Total(member bool) int {
	sum := 0
	for _, it := range o.Items {
		if it.Qty > 10 && member {
			sum += it.Price * it.Qty * 9 / 10
		} else {
			sum += it.Price * it.Qty
		}
	}
	return sum
}

func (o Order) empty() bool { return len(o.Items) == 0 }
