import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import { AccessToken } from 'livekit-server-sdk';

const app = express();
const PORT = parseInt(process.env.PORT || '8080', 10);
const CORS_ORIGINS = (process.env.CORS_ORIGINS || 'http://localhost:3000')
	.split(',')
	.map((s: string) => s.trim());

app.use(cors({ origin: CORS_ORIGINS, credentials: true }));

app.get('/health', (_req, res) => res.json({ ok: true }));

app.get('/api/token', async (req, res) => {
	const identity =
		(req.query.identity as string) ||
		`user-${Math.random().toString(36).slice(2)}`;
	const room = process.env.ROOM_NAME || 'va-room';

	const at = new AccessToken(
		process.env.LIVEKIT_API_KEY!,
		process.env.LIVEKIT_API_SECRET!,
		{
			identity,
		},
	);
	at.addGrant({
		room,
		roomJoin: true,
		canPublish: true,
		canSubscribe: true,
		canPublishData: true,
	});

	const token = await at.toJwt();
	res.json({ token, identity, room });
});

app.listen(PORT, () => {
	console.log(`Token server running on :${PORT}`);
});
