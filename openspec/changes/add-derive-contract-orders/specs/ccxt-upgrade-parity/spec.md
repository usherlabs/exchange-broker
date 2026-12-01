## ADDED Requirements

### Requirement: Existing venues keep their requests across a CCXT upgrade
A CCXT upgrade SHALL NOT change the method, URL, body or authentication-relevant encoding of the requests the broker sends for orders, cancellations, lookups, withdrawals, deposits and balances on Binance, MEXC, OKX, Bybit and Hyperliquid, except for values that vary by time or nonce and differences an operator has reviewed and recorded.

#### Scenario: Withdrawal keeps its network
- **WHEN** a permitted withdrawal names a network
- **THEN** the request sent to the venue carries that network

#### Scenario: Travel-rule requests keep raw encoding
- **WHEN** a Binance travel-rule request is signed
- **THEN** its signature covers the unencoded questionnaire, as before the upgrade

#### Scenario: Unreviewed difference
- **WHEN** the captured requests of the two releases differ in a way no one has reviewed
- **THEN** the parity check fails and names the venue and action
