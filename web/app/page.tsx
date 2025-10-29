'use client';

import { useEffect, useRef, useState } from 'react';
import { Room, RoomEvent, createLocalAudioTrack } from 'livekit-client';

type Turn = { role: 'user' | 'assistant'; text: string; ts: number };
type Memory = { summary: string; turns: Turn[] };

function loadMemory(): Memory {
	try {
		return JSON.parse(localStorage.getItem('va-memory') || '') as Memory;
	} catch {}
	return { summary: '', turns: [] };
}
function saveMemory(m: Memory) {
	localStorage.setItem('va-memory', JSON.stringify(m));
}

function packRecent(m: Memory, k = 8) {
	const recent = m.turns.slice(-k).map((t) => ({ role: t.role, text: t.text }));
	return { summary: m.summary, recent };
}

export default function Home() {
	const [room, setRoom] = useState<Room | null>(null);
	const [connected, setConnected] = useState(false);
	const [partial, setPartial] = useState(''); // streaming tokens line
	const [messages, setMessages] = useState<Turn[]>([]);
	const memRef = useRef<Memory>(loadMemory());
	const [speaking, setSpeaking] = useState(false);

	useEffect(() => {
		setMessages(memRef.current.turns);
	}, []);

	async function connect() {
		if (room) return;

		const tokenUrl = process.env.NEXT_PUBLIC_TOKEN_SERVER!;
		const {
			token,
			identity,
			room: roomName,
		} = await fetch(
			`${tokenUrl}?identity=web-${Math.random().toString(36).slice(2)}`,
		).then((r) => r.json());

		const r = new Room();
		await r.connect(process.env.NEXT_PUBLIC_LIVEKIT_URL!, token);
		setRoom(r);
		setConnected(true);

		// Publish mic
		const mic = await createLocalAudioTrack({
			echoCancellation: true,
			noiseSuppression: true,
			autoGainControl: true,
		});
		await r.localParticipant.publishTrack(mic);

		// Play bot TTS when track arrives
		r.on(RoomEvent.TrackSubscribed, (track, pub, participant) => {
			if (participant?.identity === 'bot' && track.kind === 'audio') {
				const el = (track as any).attach();
				el.autoplay = true;
				el.playsInline = true;
				document.getElementById('audio-mount')?.appendChild(el);
			}
		});

		// Receive token deltas / done / errors from bot
		r.on(RoomEvent.DataReceived, (payload, participant, kind) => {
			const data = new TextDecoder().decode(payload);
			try {
				const msg = JSON.parse(data);
				if (msg.type === 'delta') {
					setPartial((p) => p + msg.delta);
				} else if (msg.type === 'done') {
					const text = (partialRef.current || '').trim();
					if (text) {
						const turn: Turn = { role: 'assistant', text, ts: Date.now() };
						memRef.current.turns.push(turn);
						saveMemory(memRef.current);
						setMessages([...memRef.current.turns]);
					}
					setPartial('');
				} else if (msg.type === 'error') {
					console.error('Bot error:', msg.message);
					setPartial('');
				}
			} catch {
				/* ignore */
			}
		});

		// Small UX: reflect speaking state (if you implement client VAD later)
		setSpeaking(false);
	}

	// Stable ref for partial
	const partialRef = useRef(partial);
	useEffect(() => {
		partialRef.current = partial;
	}, [partial]);

	// Push-to-talk: send “turn_start” with context; actual voice is already live over WebRTC
	async function markTurnStart() {
		if (!room) return;
		const pack = packRecent(memRef.current, 10);
		const payload = new TextEncoder().encode(
			JSON.stringify({
				type: 'turn_start',
				summary: pack.summary,
				recent: pack.recent,
			}),
		);
		await room.localParticipant.publishData(payload, { reliable: true });
		setSpeaking(true);
	}
	function markTurnEnd(userText: string) {
		// We don’t actively send user text—the bot will use ASR final—but we store it locally for memory
		if (userText.trim()) {
			memRef.current.turns.push({
				role: 'user',
				text: userText.trim(),
				ts: Date.now(),
			});
			saveMemory(memRef.current);
			setMessages([...memRef.current.turns]);
		}
		setSpeaking(false);
	}

	// For demo: a text box to “commit” what you said (until we add on-screen captions)
	const [typed, setTyped] = useState('');
	return (
		<main className="min-h-screen bg-[radial-gradient(ellipse_at_top,_var(--tw-gradient-stops))] from-slate-900 via-gray-900 to-black text-white flex flex-col items-center">
			<div className="w-full max-w-2xl p-6">
				<header className="flex items-center justify-between mb-4">
					<h1 className="text-xl font-semibold">Realtime Voice Assistant</h1>
					{!connected ? (
						<button
							onClick={connect}
							className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500">
							Connect
						</button>
					) : (
						<span className="text-sm opacity-70">Connected</span>
					)}
				</header>

				<div className="space-y-3 mb-4">
					{messages.map((m, i) => (
						<div
							key={i}
							className={`p-3 rounded-2xl ${
								m.role === 'user' ? 'bg-indigo-900/40' : 'bg-gray-800/60'
							}`}>
							<div className="text-xs opacity-60 mb-1">{m.role}</div>
							<div>{m.text}</div>
						</div>
					))}
					{partial && (
						<div className="p-3 rounded-2xl bg-gray-800/60 border border-white/10">
							<div className="text-xs opacity-60 mb-1">
								assistant (streaming)
							</div>
							<div className="whitespace-pre-wrap">{partial}</div>
						</div>
					)}
				</div>

				<div className="flex items-center gap-2">
					<button
						onMouseDown={markTurnStart}
						onMouseUp={() => markTurnEnd(typed)}
						className={`px-5 py-3 rounded-2xl ${
							speaking ? 'bg-rose-600' : 'bg-emerald-600'
						} hover:opacity-90`}>
						{speaking ? 'Release to send' : 'Hold to talk'}
					</button>
					<input
						value={typed}
						onChange={(e) => setTyped(e.target.value)}
						placeholder="(optional) what you just said, for memory only"
						className="flex-1 px-3 py-3 rounded-2xl bg-black/40 outline-none border border-white/10"
					/>
					<button
						onClick={() => {
							memRef.current.summary = typed;
							saveMemory(memRef.current);
						}}
						className="px-3 py-3 rounded-2xl bg-gray-700 hover:bg-gray-600">
						Set Summary
					</button>
				</div>

				<div id="audio-mount" />
			</div>
		</main>
	);
}
