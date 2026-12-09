package domain

import "example.com/shop/internal/http"

func Leak() string { return http.Route }
