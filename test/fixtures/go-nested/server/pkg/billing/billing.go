package billing

import "github.com/acme/museum/pkg/store"

func Invoice(qty int) int {
	return store.Price(qty, false)
}
