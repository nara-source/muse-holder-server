# Muse Holder Server v2.0 — Dockerfile (Railway)
# Node 22 (Railway image default Node 18 TIDAK cukup — pelajaran ForgeBase:
# Node 22.12.0; pakai image node:22-slim eksplisit).
# TANPA postgresql-client: store Supabase jalan via REST PostgREST (fetch
# bawaan Node 22) — lihat store/supabase-store.js untuk alasan lengkap.
FROM node:22-slim

WORKDIR /app
COPY package.json ./
# Tanpa dependensi npm — tidak ada npm install yang dibutuhkan.
COPY server.js ./
COPY prompt-template.json ./
COPY lib ./lib
COPY store ./store
COPY bridge ./bridge
COPY public ./public

# Railway menyuntik PORT (default 8080 di server.js). EXPOSE dokumentasi saja.
EXPOSE 8080
CMD ["node", "server.js"]
