// True for an address at one of `domains` or at a subdomain of one.
export const isEmailAtDomain = (email: string, domains: string[]): boolean => {
  const host = email
    .slice(email.lastIndexOf("@") + 1)
    .trim()
    .toLowerCase()
    .replace(/\.$/, "")
  return domains.some((domain) => {
    const blocked = domain.toLowerCase()
    return host === blocked || host.endsWith(`.${blocked}`)
  })
}
