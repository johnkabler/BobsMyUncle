package domain

type Repo interface {
	Save(o Order) error
}
