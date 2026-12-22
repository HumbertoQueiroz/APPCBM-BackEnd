export const onlyNumber = (text:string) => {
  const result = text.replace(/\D/g, '');
  return result
}
