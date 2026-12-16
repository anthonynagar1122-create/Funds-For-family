// Which API this copy of the app talks to. The live site uses the production Worker; every
// other address (Vercel previews, local) uses the preview Worker and the preview database.
export const API_BASE = location.hostname === 'funds-for-family.vercel.app'
  ? 'https://funds-for-family-api.anthonynagar1122.workers.dev'
  : 'https://funds-for-family-api-preview.anthonynagar1122.workers.dev';
