import { catalogSchema, type Catalog } from "@/schemas/catalog";

// El catálogo cambia poco y se consulta en cada pedido; cachearlo evita pedirlo
// en cada compra. Se usa el caché del propio Worker, así que no hay estado que
// administrar. GitHub Pages suma su propio max-age de 600 s por delante.
const CACHE_SECONDS = 300;

export class CatalogUnavailableError extends Error {}
export class CatalogShapeError extends Error {}

/**
 * Trae el catálogo que publica la tienda en `/catalogo.json` (FMC-0054) y valida
 * su forma. Es el mismo `src/content/products.json` con que la tienda pinta los
 * productos, así que los dos leen una sola fuente. Si el archivo cambia de
 * estructura, esto falla con el campo que no cuadra en vez de dejar pasar
 * precios incorrectos.
 */
export const fetchCatalog = async (url: string): Promise<Catalog> => {
  let response: Response;
  try {
    response = await fetch(url, {
      cf: { cacheTtl: CACHE_SECONDS, cacheEverything: true },
    });
  } catch (cause) {
    throw new CatalogUnavailableError("no se pudo traer el catálogo", {
      cause,
    });
  }

  if (!response.ok) {
    throw new CatalogUnavailableError(
      `el catálogo respondió ${response.status}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch (cause) {
    throw new CatalogShapeError("el catálogo no es JSON válido", { cause });
  }

  const result = catalogSchema.safeParse(parsed);
  if (!result.success) {
    const detail = result.error.issues
      .map((i) => `${i.path.join(".")}: ${i.message}`)
      .join("; ");
    throw new CatalogShapeError(`catálogo con forma inesperada — ${detail}`);
  }

  return result.data;
};

/**
 * El catálogo, o `null` si no se pudo leer, para quien sin él no puede seguir
 * (un cobro automático) o solo pierde un dato (el panel).
 */
export const tryFetchCatalog = async (url: string): Promise<Catalog | null> => {
  try {
    return await fetchCatalog(url);
  } catch (error) {
    if (
      error instanceof CatalogUnavailableError ||
      error instanceof CatalogShapeError
    ) {
      console.error("catalogo_no_disponible", { error: error.message });
      return null;
    }
    throw error;
  }
};
