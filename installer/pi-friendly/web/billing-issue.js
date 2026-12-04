/**
 * Признак «закончились деньги» в тексте ошибки.
 *
 * Текст приходит из разных мест: от роутера (`insufficient_quota`), от провайдера
 * модели (`insufficient_user_quota`, «余额不足») и от собственных проверок.
 * Одна функция на сервер и на браузер, чтобы пополнение открывалось одинаково.
 */
export const INSUFFICIENT_FUNDS_PATTERN =
  /insufficient|quota|credit|balance|billing|payment|квот|баланс|закончился\s+лимит|недостаточно\s+(токен|средств|денег|кредит)|токен[оа]в?\s+не|额度|余额|不足/i;

export function isInsufficientFunds(text) {
  return INSUFFICIENT_FUNDS_PATTERN.test(String(text ?? ''));
}