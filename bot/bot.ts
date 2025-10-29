import 'dotenv/config';
import {
	Room,
	RoomEvent,
	RemoteAudioTrack,
	AudioSource,
	TrackPublishOptions,
	DataPacketKind,
	Participant,
	TrackPublication,
	LocalAudioTrack,
	AudioFrame,
} from '@livekit/rtc-node';
import { GoogleGenerativeAI } from '@google/generative-ai';
import {
	createClient as createDeepgram,
	LiveTranscriptionEvents,
	LiveTranscriptionEvent,
} from '@deepgram/sdk';
import { AccessToken } from 'livekit-server-sdk';
// ---------- env
const LK_URL = process.env.LIVEKIT_URL!;
const LK_KEY = process.env.LIVEKIT_API_KEY!;
const LK_SECRET = process.env.LIVEKIT_API_SECRET!;
const ROOM_NAME = process.env.ROOM_NAME || 'va-room';
const BOT_ID = process.env.BOT_IDENTITY || 'bot';

const DG_KEY = process.env.DEEPGRAM_API_KEY!;
const DG_ASR_MODEL = process.env.DG_ASR_MODEL || 'nova-2';
const DG_TTS_VOICE = process.env.DG_TTS_VOICE || 'aura-asteria-en';

const GEMINI_KEY = process.env.GOOGLE_API_KEY!;
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-1.5-flash';

// ---------- clients
const genAI = new GoogleGenerativeAI(GEMINI_KEY);
const model = genAI.getGenerativeModel({ model: GEMINI_MODEL });
const deepgram = createDeepgram(DG_KEY);

// ---------- helpers
type ContextMsg = {
	type: 'turn_start';
	summary: string;
	recent: { role: 'user' | 'assistant'; text: string }[];
};

const userContext = new Map<
	string,
	{ summary: string; recent: { role: 'user' | 'assistant'; text: string }[] }
>();

function systemPrompt() {
	return `You are a fast, friendly voice assistant. Keep answers concise (2–4 sentences).
Speakable output only (no markdown). If unsure, ask one short clarifying question.`;
}

function buildPrompt(
	summary: string,
	recent: { role: 'user' | 'assistant'; text: string }[],
	userText: string,
) {
	const convo = recent
		.map((t) => `${t.role === 'user' ? 'User' : 'Assistant'}: ${t.text}`)
		.join('\n');
	return `${systemPrompt()}

Summary:
${summary || '(none)'}

Recent turns:
${convo || '(none)'}

User: ${userText}
Assistant:`;
}

let currentCancel: (() => void) | null = null;

function cancelActive() {
	if (currentCancel) {
		currentCancel();
		currentCancel = null;
	}
}

async function main() {
	const room = new Room();

	// Generate access token
	const at = new AccessToken(LK_KEY, LK_SECRET, { identity: BOT_ID });
	at.addGrant({
		roomJoin: true,
		room: ROOM_NAME,
		canPublish: true,
		canSubscribe: true,
		canPublishData: true,
	});
	const token = await at.toJwt();

	await room.connect(LK_URL, token);

	// Create a programmatic audio source for bot TTS
	const source = new AudioSource(48000, 1);
	const track = LocalAudioTrack.createAudioTrack('bot-tts', source);
	const pub = await room.localParticipant?.publishTrack(
		track,
		new TrackPublishOptions(),
	);

	// Data channel: receive summary+recent at turn start
	room.on(
		RoomEvent.DataReceived,
		(payload, participant: Participant | undefined, kind) => {
			if (kind !== DataPacketKind.KIND_RELIABLE) return;
			try {
				const msg = JSON.parse(new TextDecoder().decode(payload)) as ContextMsg;
				if (msg.type === 'turn_start') {
					userContext.set(participant?.identity || 'unknown', {
						summary: msg.summary || '',
						recent: msg.recent || [],
					});
				}
			} catch {
				/* ignore */
			}
		},
	);

	// Subscribe to user mic; we'll pipe it to Deepgram ASR realtime
	room.on(
		RoomEvent.TrackSubscribed,
		async (
			track: RemoteAudioTrack,
			pub: TrackPublication,
			participant: Participant | undefined,
		) => {
			if (!(track instanceof RemoteAudioTrack)) return;
			if (!participant || participant.identity === BOT_ID) return;

			console.log(`Subscribed to ${participant.identity} audio`);

			// Deepgram realtime ASR session
			const dg = deepgram.listen.live({
				model: DG_ASR_MODEL,
				interim_results: true,
				vad_events: true,
				encoding: 'linear16',
				sample_rate: 48000, // we receive 48k from WebRTC
				punctuate: true,
			});

			// send audio frames to Deepgram - read frames directly from track
			(async () => {
				while (true) {
					try {
            console.log(`Capturing frame from track ${track.trackId}`);
						const frame = await (track as any as any).captureFrame();
						// Convert Float32 to Int16 for Deepgram
						const samples = frame.data; // Float32Array
						const int16 = new Int16Array(samples.length);
						for (let i = 0; i < samples.length; i++) {
							int16[i] = Math.max(-32768, Math.min(32767, samples[i] * 32767));
						}
						dg.send(int16.buffer);
					} catch (e) {
						break; // Track ended
					}
				}
			})();

			dg.on(
				LiveTranscriptionEvents.Transcript,
				async (evt: LiveTranscriptionEvent) => {
					const ch = evt.channel?.alternatives?.[0];
					if (!ch) return;

					// When Deepgram emits a "speech_final" (end-of-utterance) we treat it as turn end
					if (evt.type === 'Results' && evt.is_final) {
						const userText = ch.transcript?.trim();
						if (!userText) return;

						cancelActive(); // stop any ongoing LLM/TTS

						const ctx = userContext.get(participant.identity) || {
							summary: '',
							recent: [],
						};
						const prompt = buildPrompt(ctx.summary, ctx.recent, userText);

						// Stream Gemini tokens to client via DataChannel
						const sendDelta = (delta: string) => {
							room.localParticipant?.publishData(
								new TextEncoder().encode(
									JSON.stringify({ type: 'delta', delta }),
								),
								{ reliable: true },
							);
						};

						// Start LLM stream
						const ctrl = new AbortController();
						currentCancel = () => ctrl.abort();

						let finalText = '';
						try {
							const stream = await model.generateContentStream(
								{
									contents: [{ role: 'user', parts: [{ text: prompt }] }],
								},
								{ signal: ctrl.signal as any },
							);

							for await (const chunk of stream.stream) {
								const token = chunk?.text();
								if (token) {
									sendDelta(token);
									finalText += token;
								}
							}

							// Close token stream marker (optional)
							room.localParticipant?.publishData(
								new TextEncoder().encode(JSON.stringify({ type: 'done' })),
								{ reliable: true },
							);

							// TTS: stream finalText to audio source
							if (finalText.trim()) {
								// Deepgram TTS streaming → write PCM frames into AudioSource
								const speak = await deepgram.speak.request(
									{ text: finalText },
									{
										model: DG_TTS_VOICE,
										encoding: 'linear16',
										sample_rate: 48000,
										container: 'none',
									},
								);

								const reader = await speak.getStream();
								if (!reader) throw new Error('No stream from Deepgram TTS');

								currentCancel = () => {
									try {
										reader.cancel();
									} catch {}
								};

								const readerObj = reader.getReader();
								try {
									while (true) {
										const { done, value } = await readerObj.read();
										if (done) break;

										// value is Uint8Array of 16-bit PCM at 48k
										// Convert Int16 -> Float32 for AudioSource
										const i16 = new Int16Array(
											value.buffer,
											value.byteOffset,
											value.byteLength / 2,
										);
										const f32 = new Float32Array(i16.length);
										for (let i = 0; i < i16.length; i++)
											f32[i] = i16[i] / 0x7fff;

										const audioFrame = new AudioFrame(
											new Int16Array(f32.buffer) as any as Int16Array,
											48000,
											1,
											f32.length as any,
										);
										await source.captureFrame(audioFrame);
									}
									currentCancel = null;
								} catch (e) {
									console.error('TTS stream error:', e);
									currentCancel = null;
								}
							}
						} catch (e) {
							// notify client of error
							room.localParticipant?.publishData(
								new TextEncoder().encode(
									JSON.stringify({ type: 'error', message: String(e) }),
								),
								{ reliable: true },
							);
							currentCancel = null;
						}
					}
				},
			);

			// Simple barge-in: if Deepgram VAD says speech_started while bot is talking, cancel
			dg.on(LiveTranscriptionEvents.UtteranceEnd, () => cancelActive());

			dg.on('close', () => console.log('Deepgram closed'));
			dg.on('error', (e: any) => console.error('Deepgram error', e));
		},
	);

	console.log(`Bot connected as ${BOT_ID}, room: ${ROOM_NAME}`);
}

main().catch(console.error);
