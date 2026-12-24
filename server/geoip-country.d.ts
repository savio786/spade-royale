declare module 'geoip-country' { const g: { lookup(ip: string): { country: string; name: string } | null }; export default g; }
declare module 'fast-geoip' { const g: { lookup(ip: string): Promise<{ country: string; region: string; city: string } | null> }; export default g; }
