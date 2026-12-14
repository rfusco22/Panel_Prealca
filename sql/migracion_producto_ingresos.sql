-- ingresos.producto_id: qué producto se cobró.
--
-- Hasta ahora el ingreso guardaba solo el texto de la resistencia
-- ("280 kgf/cm²"). Eso no alcanza para mostrar el producto como se nombra en
-- planta (280 5"): hay varios productos con la misma resistencia y distinta
-- pulgada, y el texto no dice cuál de ellos fue.
--
-- La columna admite NULL: los ingresos ya cargados no tienen con qué
-- completarse. Mientras tanto el listado busca la pulgada por el texto de la
-- resistencia, solo cuando un único producto la tiene; si hay más de uno,
-- hay que editar el ingreso y elegir el producto.
--
-- Igual que con las otras migraciones de ingresos: una sola sentencia, sin
-- consultar information_schema (el usuario del hosting no tiene permiso).
-- Si sale "#1060 - Duplicate column name 'producto_id'", ya está aplicada.
-- La app también la crea sola desde ensureColumns() en
-- app/api/ingresos/route.ts.

ALTER TABLE ingresos ADD COLUMN producto_id INT NULL;

SHOW COLUMNS FROM ingresos LIKE 'producto_id';
