import type { NextConfig } from 'next';

const config: NextConfig = {
  // Only API routes and two static pages; no images or i18n needed.
  poweredByHeader: false,
};
export default config;
