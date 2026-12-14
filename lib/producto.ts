/**
 * Etiqueta corta de un producto de concreto: la resistencia con su pulgada,
 * como se nombra en planta. "280 kgf/cm²" con pulgada 5 queda `280 5"`, y
 * "280 kgf/cm² FIBRA" queda `280 5" FIBRA`.
 *
 * Se quita la unidad "kgf/cm²" en cualquiera de las formas en que está cargada
 * (con o sin espacios, con ² o con 2). Si no hay pulgada se devuelve solo la
 * resistencia, sin inventarle una.
 */
export function etiquetaProducto(resistencia?: string | null, pulgada?: string | number | null): string {
  const r = String(resistencia ?? '')
    .replace(/kgf\s*\/\s*cm\s*[²2]?/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!r) return '';

  // La pulgada se guarda como número ("5"); si alguna vino con comillas no se
  // duplican.
  const p = String(pulgada ?? '').trim().replace(/["”″]+$/, '').trim();
  if (!p) return r;

  const [numero, ...resto] = r.split(' ');
  return [numero, `${p}"`, ...resto].join(' ');
}
