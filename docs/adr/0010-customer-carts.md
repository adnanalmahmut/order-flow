# ADR 0010: Persist customer carts and quote current prices

## Context

A customer cart can span multiple stores. Prices, stock and sale eligibility can change while a line remains in the cart.

## Decision

PostgreSQL owns one cart per authenticated user and one line per product in that cart. The product foreign key supplies the store relationship. Every mutation locks the user's cart before reading or changing its lines. Each line occupies a unique slot numbered 1 through 100, which enforces the distinct-product limit in PostgreSQL. Quantities range from 1 through 99. PUT sets the absolute quantity.

Read current sale data and available stock through bounded Catalog and Inventory batches. Return unavailable lines with their current unit price, requested quantity and availability reason. Their line total is zero. Only available lines contribute to store subtotals and the cart total. Amounts are integer USD cents. The maximum possible cart total is 21,260,088,105,300 cents.

## Consequences

Reads and updates of one cart serialize. Prices and availability are advisory until checkout. Cart operations never reserve or deduct stock. Customers can remove unavailable lines or clear the whole cart.
