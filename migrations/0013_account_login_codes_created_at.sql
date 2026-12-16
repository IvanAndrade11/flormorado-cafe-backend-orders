-- FMC-0056: el tope diario de códigos cuenta los emitidos desde la medianoche
-- UTC en toda la tabla, en cada pedido de código. Sin este índice, esa cuenta
-- recorre la tabla entera, que solo crece.
CREATE INDEX idx_account_login_codes_created_at ON account_login_codes (created_at);
