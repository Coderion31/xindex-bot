"""Music search restricted to unprotected public broadcast channels."""
import asyncio
import json
import re
import time
import unicodedata
from dataclasses import dataclass

from telethon import errors, functions, types


BOT = "NovaAI_1324Bot"
BOT_ID = 8996868847
USERNAME = re.compile(r"[A-Za-z][A-Za-z_0-9]{3,31}")
PUBLIC_SOURCES = ["Yenglish", "linguahost", "miandandy", "miyagi_and"]
FUNK_SOURCES = ["brasilphonk", "brazilian_phonk", "phonk_trap", "krasherphonk"]
MUSIC = types.InputMessagesFilterMusic()


def key(value):
    value = unicodedata.normalize("NFKC", value).lower().replace("ё", "е")
    value = re.sub(r"(?:https?://t\.me/|@)\w+", "", value)
    value = re.sub(r"['’]", "", value)
    return " ".join(re.findall(r"[^\W_]+", value))


def public_channel(channel):
    return (isinstance(channel, types.Channel) and channel.broadcast and channel.username
            and not channel.noforwards and not channel.restricted)


@dataclass
class Track:
    artist: str
    title: str
    channel: str
    post: int
    audio: object

    def choice(self):
        return {"channel": self.channel, "id": self.post,
                "label": " — ".join(filter(None, (self.artist, self.title)))[:100]}

    def score(self, query):
        artist, title, words = key(self.artist), key(self.title), key(query)
        if not title or not words:
            return 0
        if words in (artist + " " + title, title + " " + artist):
            return 3
        if words == title:
            return 2
        if set(words.split()) <= set((artist + " " + title).split()):
            return 1
        return 0


def extract(message, channel):
    if not public_channel(channel) or not isinstance(message, types.Message):
        return None
    if message.noforwards or message.restriction_reason or not message.audio or message.voice:
        return None
    meta = next((a for a in message.audio.attributes if isinstance(a, types.DocumentAttributeAudio)), None)
    if not meta or meta.voice or not meta.duration:
        return None
    title = meta.title or re.sub(r"\.[a-z0-9]{2,5}$", "", message.file.name or "", flags=re.I)
    artist = meta.performer or ""
    if not key(artist) and re.search(r"\s[-—–]\s", title):
        artist, title = re.split(r"\s+[-—–]\s+", title, maxsplit=1)
    if not title:
        return None
    return Track(artist, title, channel.username, message.id, message.audio)


def from_page(page):
    channels = {c.id: c for c in page.chats if public_channel(c)}
    result = []
    for msg in page.messages:
        peer = getattr(msg, "peer_id", None)
        if isinstance(peer, types.PeerChannel):
            track = extract(msg, channels.get(peer.channel_id))
            if track:
                result.append(track)
    return result


def rank(tracks, query):
    distinct = {}
    for track in tracks:
        score = track.score(query)
        if score:
            identity = (key(track.artist), key(track.title))
            distinct.setdefault(identity, (score, track))
    if not distinct:
        return []
    best = max(item[0] for item in distinct.values())
    return [track for score, track in distinct.values() if score == best][:5]


class Search:
    def __init__(self, client, report):
        self.client = client
        self.report = report
        self.peers = {}
        self.pause_until = 0
        self.lock = asyncio.Lock()

    async def channel(self, name):
        if not USERNAME.fullmatch(name):
            return None
        peer = self.peers.get(name.lower())
        if peer is None or time.monotonic() - peer[0] > 300:
            entity = await self.client.get_entity("@" + name)
            if not public_channel(entity) or entity.username.lower() != name.lower():
                return None
            if len(self.peers) >= 100:
                self.peers.clear()
            self.peers[name.lower()] = time.monotonic(), entity
            return entity
        return peer[1]

    async def in_channel(self, name, term):
        try:
            channel = await self.channel(name)
            if not channel:
                return []
            matches = await self.client.get_messages(channel, search=term, filter=MUSIC, limit=30)
            return [t for m in matches if (t := extract(m, channel))]
        except errors.FloodWaitError:
            raise
        except (ValueError, errors.RPCError):
            return []

    async def posts(self, term):
        try:
            quota = await self.client(functions.channels.CheckSearchPostsFloodRequest(query=term))
            if not quota.query_is_free and not quota.remains:
                return []
            page = await self.client(functions.channels.SearchPostsRequest(
                query=term, limit=50, offset_rate=0, offset_peer=types.InputPeerEmpty(), offset_id=0))
            return from_page(page)
        except errors.FloodWaitError:
            raise
        except errors.RPCError:
            return []

    async def search(self, task):
        name = str(task.get("name", "")).strip()
        channel = task.get("channel")
        if channel and "id" in task:
            peer = await self.channel(channel)
            if not peer:
                return []
            post = await self.client.get_messages(peer, ids=int(task["id"]))
            track = extract(post, peer)
            return [track] if track else []
        if not key(name) or len(name) > 200:
            return []
        parts = re.split(r"\s+-\s+|\s*[—–]\s*", name, maxsplit=1)
        term = parts[-1].strip()
        if channel:
            return rank(await self.in_channel(channel, term), name)
        tracks = []
        try:
            page = await self.client(functions.messages.SearchGlobalRequest(
                q=term, broadcasts_only=True, filter=MUSIC, min_date=None, max_date=None,
                limit=60, offset_rate=0, offset_peer=types.InputPeerEmpty(), offset_id=0))
            tracks = from_page(page)
        except errors.FloodWaitError:
            raise
        except errors.RPCError:
            pass
        hits = rank(tracks, name)
        if hits and hits[0].score(name) >= 2:
            return hits
        tracks.extend(await self.posts(name))
        hits = rank(tracks, name)
        if hits and hits[0].score(name) >= 2:
            return hits
        sources = FUNK_SOURCES if re.search(r"\b(?:montagem|funk|phonk|фонк)\b", name, re.I) else PUBLIC_SOURCES
        for source in sources:
            tracks.extend(await self.in_channel(source, term))
            hits = rank(tracks, name)
            if hits and hits[0].score(name) == 3:
                break
        return rank(tracks, name)

    async def handle(self, event):
        if not event.is_private or event.sender_id != BOT_ID or event.out:
            return
        header, _, payload = event.raw_text.partition("\n")
        if not re.fullmatch(r"/xfind [a-f0-9]{32}", header):
            return
        if abs(time.time() - event.date.timestamp()) > 22:
            return
        if self.lock.locked() or time.monotonic() < self.pause_until:
            if time.monotonic() >= self.pause_until:
                await event.reply("/xmusic []", silent=True)
            return
        async with self.lock:
            self.report("Ищу трек в открытых каналах Telegram…")
            try:
                task = json.loads(payload)
                hits = await asyncio.wait_for(self.search(task), 12)
                if len(hits) == 1 and ("id" in task or hits[0].score(task["name"]) >= 2):
                    # Existing Telegram media reference, with no transfer of the source caption.
                    await self.client.send_file(BOT_ID, hits[0].audio, reply_to=event.id, silent=True)
                    self.report("Аудиозапись передана боту. Жду новый запрос.")
                    return
                choices = [item.choice() for item in hits]
                await event.reply("/xmusic " + json.dumps(choices, ensure_ascii=False), parse_mode=None, silent=True)
                self.report("Варианты переданы боту." if hits else "Точное совпадение не найдено. Жду новый запрос.")
                return
            except errors.FloodWaitError as exc:
                self.pause_until = time.monotonic() + exc.seconds
                self.report("Telegram ограничил поиск на " + str(exc.seconds) + " с.")
                return
            except (TimeoutError, errors.RPCError, ValueError, TypeError):
                self.report("Telegram не выдал запись. Бот проверит резервные источники.")
            await event.reply("/xmusic []", silent=True)
