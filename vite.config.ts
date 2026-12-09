import path from 'path';
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig(({ mode }) => {
    const env = loadEnv(mode, '.', '');
    return {
      server: {
        port: 3000,
        host: '0.0.0.0',
      },
      plugins: [react(), tailwindcss()],
      define: {
        // Never inject API keys here: `define` values end up in the public bundle. AI keys are read
        // server-side only, by api/llm.ts. Supabase anon key/URL are public by design (RLS).
        'process.env.SUPABASE_URL': JSON.stringify(env.SUPABASE_URL),
        'process.env.SUPABASE_ANON_KEY': JSON.stringify(env.SUPABASE_ANON_KEY),
        // Model ids as configuration, never literals: defaults live in src/services/geminiConfig.ts.
        'process.env.GEMINI_MODEL': JSON.stringify(env.GEMINI_MODEL),
        'process.env.GEMINI_MODEL_FALLBACK': JSON.stringify(env.GEMINI_MODEL_FALLBACK),
        'process.env.GEMINI_MODEL_TTS': JSON.stringify(env.GEMINI_MODEL_TTS),
        'process.env.APP_VERSION': JSON.stringify((process.env.VERCEL_GIT_COMMIT_SHA ?? 'dev').slice(0, 7)),
      },
      resolve: {
        dedupe: ['react', 'react-dom'],
        alias: {
          '@': path.resolve(__dirname, './src'),
        }
      },
      build: {
        sourcemap: true,
        // Phase 11 (20_landing_shareables.md §2): the landing is a separate, React-free static
        // page at "/" so it doesn't ship the game's ~480kB gzip bundle to a visitor who hasn't
        // decided to play yet. `index.html` (landing) and `docentes.html` are both plain HTML
        // sharing only `src/index.css` (design tokens) and `src/landing.ts` (lang toggle +
        // funnel events) -- neither imports React. `play.html` is the actual game SPA, what
        // `index.html` used to be before this phase. Vercel routes the clean `/play` and
        // `/docentes` URLs to these files via vercel.json rewrites (see that file's own comment
        // for why a rewrite, not a rename, was used).
        rollupOptions: {
          input: {
            main: path.resolve(__dirname, 'index.html'),
            play: path.resolve(__dirname, 'play.html'),
            docentes: path.resolve(__dirname, 'docentes.html'),
            // One page per teacher resource (user request, post-launch): each gets the landing's
            // own design system, not a raw file download. vercel.json maps these to clean
            // /docentes/<resource> URLs, same rewrite pattern as /play and /docentes above.
            docentesGuia: path.resolve(__dirname, 'docentes-guia.html'),
            docentesConsignas: path.resolve(__dirname, 'docentes-consignas.html'),
            docentesEcuaciones: path.resolve(__dirname, 'docentes-ecuaciones.html'),
            docentesEspacio: path.resolve(__dirname, 'docentes-espacio.html'),
            docentesPlanClase: path.resolve(__dirname, 'docentes-plan-clase.html'),
            docentesDiapositivas: path.resolve(__dirname, 'docentes-diapositivas.html'),
            // v4 preview (mejora-general/files/21_fusion_ecosim.md): single-level, monthly,
            // map-based version, published apart from the main game as "what comes next".
            territorio: path.resolve(__dirname, 'territorio.html'),
            // v5/26: anonymous questionnaire for Territorio (no Supabase client in this bundle).
            territorioEncuesta: path.resolve(__dirname, 'territorio-encuesta.html'),
            // Aula del taller FCF-UNaM (3/12/2026): pagina estatica autocontenida, sin React. Ruta /taller.
            taller: path.resolve(__dirname, 'taller.html'),
            // Diagrama stock-flujo del modelo 2.0 (pagina estatica autocontenida, sin React). Ruta /diagrama-flujos.
            diagramaFlujos: path.resolve(__dirname, 'diagrama-flujos.html'),
            // Version en ingles del mismo diagrama. Ruta /diagrama-flujos/en.
            diagramaFlujosEn: path.resolve(__dirname, 'diagrama-flujos-en.html'),
          },
        },
      },
    };
});
