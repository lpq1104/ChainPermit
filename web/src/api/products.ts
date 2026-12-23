export function productId(name:string) {
  const normalized=name.trim().normalize('NFKC')
  const bytes=new TextEncoder().encode(normalized)
  return 'p_'+btoa(String.fromCharCode(...bytes)).replaceAll('+','-').replaceAll('/','_').replaceAll('=','')
}
export function productName(id:string) {
  if(id==='keyboard')return '键盘'
  if(!id.startsWith('p_'))return id
  try {
    const text=id.slice(2).replaceAll('-','+').replaceAll('_','/')
    return new TextDecoder('utf-8',{fatal:true}).decode(Uint8Array.from(atob(text),c=>c.charCodeAt(0)))
  } catch { return id }
}
