// A self-contained, immutable test origin. It has neither JavaScript nor a backend.
export const shopOrigin = 'flow://staging/';
export type Scene = 'cart' | 'processing' | 'receipt';
const stylesheet = `
  * { box-sizing: border-box; margin: 0 }
  body { background: #f5f6fa; color: #242538; font: 16px system-ui, sans-serif }
  body > header { display: flex; align-items: center; justify-content: space-between;
    height: 76px; padding: 0 54px; background: white; border-bottom: 1px solid #e6e7ed }
  strong { font-size: 23px; letter-spacing: -.8px }
  header strong { display: flex; align-items: center; gap: 10px }
  .mark { display: flex; align-items: center; gap: 3px; transform: skew(-12deg) }
  .mark i { width: 6px; height: 18px; border-radius: 4px; background: #4c4fe4 }
  .mark i:nth-child(2) { height: 30px }
  header span { color: #4b5277; background: #eef0ff; padding: 7px 14px; border-radius: 24px; font-size: 14px }
  main { max-width: 818px; padding: 34px 16px; margin: auto }
  h1 { font-size: 32px; font-weight: 650; letter-spacing: -.7px; margin-bottom: 25px; display: flex; gap: 12px; align-items: center }
  h1 svg { color: #168461 }
  article { display: flex; gap: 18px }
  section { padding: 24px; background: white; border-radius: 22px; flex: 1;
    box-shadow: 0 4px 18px #17194406; border: 1px solid #e6e7ef }
  .product { flex: 1.45; display: flex; flex-direction: column; justify-content: space-between }
  .row { display: flex; align-items: center; gap: 20px }
  .art { background: #e5e7fd; border-radius: 16px; flex: 0 0 142px; height: 142px }
  h2 { font-size: 21px; font-weight: 650; letter-spacing: -.4px }
  small { font-size: 14px; color: #65697d; display: block; margin: 7px 0 20px }
  p { display: flex; gap: 10px; justify-content: space-between; margin: 18px 0; font-size: 15px; color: #62657a }
  b { color: #262840; font-weight: 550 }
  .line { border-top: 1px solid #ececf2; margin-top: 20px; padding-top: 17px; margin-bottom: 6px }
  .total { font-size: 19px; color: #242538; font-weight: 600 }
  button { margin-top: 14px; width: 100%; padding: 14px; border: 0; background: #4a4cd9; color: white;
    font: 600 16px system-ui; border-radius: 25px }
  .receipt button { background: #d6f5e8; color: #106344 }
  .processing button { background: #e6e7fc; color: #393c8d }
  details { margin-top: 12px; color: #4b5277; font-size: 14px }
  summary { cursor: pointer; color: #4a4cd9 }
  details[open] summary { margin-bottom: 5px }
  footer { text-align: center; color: #646981; font-size: 14px; margin-top: 23px }
`;
const product = `<svg class="art" viewBox="0 0 150 150" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <linearGradient id="band" x2=".9" y2=".7"><stop stop-color="#9b9fb5"/><stop offset=".48" stop-color="#343449"/>
      <stop offset="1" stop-color="#15172a"/></linearGradient>
    <linearGradient id="pad" x2="1" y2=".2"><stop stop-color="#222538"/><stop offset=".5" stop-color="#484c60"/>
      <stop offset="1" stop-color="#111729"/></linearGradient>
    <radialGradient id="case" cx=".25" cy=".3" r=".9"><stop stop-color="#696b89"/><stop offset=".65" stop-color="#343851"/>
      <stop offset="1" stop-color="#171933"/></radialGradient>
  </defs>
  <ellipse cx="76" cy="132" rx="46" ry="5" fill="#cdd0f3"/>
  <g transform="rotate(-14 75 75)">
    <path d="M28 87 C6 -1 143 -1 121 87" fill="none" stroke="#161731" stroke-width="12"/>
    <path d="M26 74 C15 0 135 0 124 74" fill="none" stroke="url(#band)" stroke-width="11"/>
    <path d="M40 34 Q73 1 109 34" fill="none" stroke="#bbbed5" stroke-width="2"/>
    <g id="ear" transform="rotate(-7 42 97)"><rect x="33" y="71" width="26" height="54" rx="12" fill="url(#pad)"/>
      <rect x="21" y="72" width="23" height="51" rx="11" fill="url(#band)"/>
      <ellipse cx="26" cy="97" rx="10" ry="22" fill="url(#case)"/></g>
    <use href="#ear" transform="translate(150 0) scale(-1 1)"/>
    <path d="M120 89l5 0" stroke="#d2d5e6" stroke-width="1.6" stroke-linecap="round"/>
  </g>
</svg>`;

function page(scene: Scene) {
  const paid = scene === 'receipt';
  const title = paid ? 'Заказ оформлен' : scene === 'cart' ? 'Ваша корзина' : 'Проверяем оплату';
  const action = paid ? 'Оплачено один раз' : scene === 'cart' ? 'Оплатить 12 900 ₽' : 'Обработка платежа…';
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><title>Поток · Тестовая корзина</title>
    <link rel="stylesheet" href="style.css"></head><body class="${scene}">
    <header><strong><span class="mark"><i></i><i></i><i></i></span>Волна</strong><span>Тестовый магазин</span></header>
    <main><h1>${paid ? '<svg width="36" height="36" viewBox="0 0 36 36"><circle cx="18" cy="18" r="17" fill="currentColor"/><path d="M10 18l5 5 11-11" stroke="white" fill="none" stroke-width="3" stroke-linecap="round"/></svg>' : ''}${title}</h1>
    <article><section class="product"><div class="row">${product}
    <div><h2>Наушники Air 02</h2><small>Графит · 1 шт.</small><b>12 900 ₽</b></div></div>
    <p class="line">${paid ? 'Заказ <b>№ 7148</b>' : 'Способ оплаты <b>Тестовая карта</b>'}</p>
    <details><summary>Условия доставки</summary>Самовывоз из магазина завтра.</details></section>
    <section><h2>${paid ? 'Чек' : 'Ваш заказ'}</h2>
    <p>Товары <b>12 900 ₽</b></p><p>Доставка <b>Бесплатно</b></p>
    <p class="line total">Итого <b>12 900 ₽</b></p><button disabled>${action}</button></section></article>
    <footer>Демонстрация · Деньги не списываются</footer></main></body></html>`;
}
const files = new Map([
  ['cart', page('cart')], ['processing', page('processing')], ['receipt', page('receipt')], ['style.css', stylesheet],
]);
export function isSceneResource(url: string) {
  return url.startsWith(shopOrigin) && files.has(url.slice(shopOrigin.length));
}

export function serveScene(request: Request): Response {
  if (request.method !== 'GET' || !isSceneResource(request.url)) return new Response(null, { status: 403 });
  const name = request.url.slice(shopOrigin.length);
  return new Response(files.get(name), { headers: {
    'Content-Type': name === 'style.css' ? 'text/css; charset=utf-8' : 'text/html; charset=utf-8',
    'Content-Security-Policy': "default-src 'none'; style-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store',
  } });
}
