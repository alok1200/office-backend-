export function integerInput(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) ? value : NaN;
  if (typeof value !== 'string' || !/^[0-9]+$/.test(value.trim())) return NaN;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : NaN;
}
