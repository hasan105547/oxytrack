# OxyTrack – Air Quality Checker

Structure:
- index.html        → frontend
- api/readings.js   → backend (Vercel Serverless Function)
- vercel.json, package.json

## Deploy
1. GitHub repo te ei folder push koro (ba `npm i -g vercel` then `vercel --prod`).
2. vercel.com → Add New Project → repo select → Deploy.
3. Data permanent rakhte: Project → Storage → Marketplace → "Upstash Redis" add koro → Connect to project → Redeploy.
   (KV_REST_API_URL / KV_REST_API_TOKEN auto set hoye jabe.)

Redis chhara chalale data temporary thake (server restart hole hariye jay).
