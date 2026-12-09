package application

import (
	"fmt"

	d "example.com/shop/internal/domain"
)

type Service struct {
	repo d.Repo
}

func (s *Service) Place(o d.Order, express bool) error {
	switch {
	case express && o.Total(true) > 100:
		return fmt.Errorf("manual review")
	case len(o.Items) == 0:
		return fmt.Errorf("empty")
	default:
		return s.repo.Save(o)
	}
}
