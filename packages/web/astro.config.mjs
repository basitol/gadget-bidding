import { defineConfig } from 'astro/config';

export default defineConfig({
  site: 'https://www.gadgetsbidding.com',
  trailingSlash: 'ignore',
  build: { format: 'directory' },
  // Bundle the scroll and 3D libraries at startup. Found later, they make Vite re-bundle
  // mid-load, which leaves Astro's dev toolbar on a stale bundle (504 in dev).
  vite: {
    optimizeDeps: {
      include: ['gsap', 'gsap/ScrollTrigger', 'three', 'three/examples/jsm/environments/RoomEnvironment.js'],
    },
  },
});
