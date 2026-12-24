declare module 'geoip-country' { const g: { lookup(ip: string): { country: string; name: string } | null }; export default g; }
