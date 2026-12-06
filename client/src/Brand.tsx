export function BrandMark() {
  return <img className="brand-mark" src="/brand-mark.svg" alt="" />
}

export function Brand() {
  return (
    <a className="brand" href="#home" aria-label="LAN Bridge home">
      <BrandMark />
      <span className="brand-name">LAN <strong>Bridge</strong></span>
    </a>
  )
}
