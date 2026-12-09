package store

func Price(qty int, member bool) int {
	if qty > 10 && member {
		return qty * 9
	}
	return qty * 10
}
