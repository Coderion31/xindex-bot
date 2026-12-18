"""XINDEX Music. Local Windows client for a dedicated Telegram account."""
import asyncio
import ctypes
import json
import logging
import queue
import re
import threading
import time
import tkinter as tk
import urllib.request
import webbrowser
from tkinter import messagebox, ttk

import qrcode
from telethon import TelegramClient, errors, events
from telethon.sessions import StringSession

from device import STORE, device_key, read, save
from tracks import BOT, BOT_ID, Search

ENDPOINT = "https://xindex-bot.vercel.app/api/webhook"
logging.disable(logging.CRITICAL)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def pulse(user, online=True):
    request = urllib.request.Request(
        ENDPOINT, data=json.dumps({"id": user, "online": online}).encode(),
        headers={"X-Xindex-Device": device_key(), "Content-Type": "application/json"})
    try:
        with urllib.request.build_opener(NoRedirect()).open(request, timeout=7) as response:
            return json.load(response).get("ok") is True
    except (OSError, ValueError):
        return False


class App:
    def __init__(self):
        self.root = tk.Tk()
        self.root.title("XINDEX Music · Telegram")
        self.root.geometry("550x610")
        self.root.minsize(510, 560)
        self.root.configure(bg="#f5f7fb")
        self.root.option_add("*Font", "{Segoe UI} 11")
        self.root.protocol("WM_DELETE_WINDOW", self.close)
        self.frame = tk.Frame(self.root, bg="#f5f7fb")
        self.frame.pack(fill="both", expand=True, padx=30, pady=24)
        self.events = queue.Queue()
        self.stop = threading.Event()
        self.logout = False
        self.password = queue.Queue()
        self.worker = None
        self.status = tk.StringVar()
        self.root.after(100, self.poll)
        credentials = read("account.bin")
        if credentials:
            self.connect(credentials)
        else:
            self.setup()

    def screen(self, title):
        for item in self.frame.winfo_children():
            item.destroy()
        self.label("XINDEX MUSIC", 10, "#2259b9", True)
        self.label(title, 19, "#17263c", True)
        self.status.set("")

    def label(self, text, size=11, color="#344155", bold=False):
        tk.Label(self.frame, text=text, wraplength=465, bg="#f5f7fb", fg=color, justify="left",
                 font=("Segoe UI",size,"bold" if bold else "normal")).pack(anchor="w", pady=5)

    def status_line(self):
        tk.Label(self.frame, textvariable=self.status, fg="#1c559d", bg="#f5f7fb",
                 justify="left", wraplength=460).pack(anchor="w", pady=8)

    def button(self, text, handler):
        ttk.Button(self.frame, text=text, command=handler, padding=8).pack(anchor="w", pady=6)

    def setup(self):
        self.screen("Подключить аккаунт Telegram")
        self.label("Используй отдельный аккаунт для музыки. Открой API development tools и создай приложение Telegram.")
        self.button("Открыть my.telegram.org/apps", lambda: webbrowser.open("https://my.telegram.org/apps"))
        self.label("API ID")
        api = ttk.Entry(self.frame)
        api.pack(fill="x", ipady=4)
        self.label("API Hash")
        secret = ttk.Entry(self.frame, show="•")
        secret.pack(fill="x", ipady=4)
        self.label("Сессия хранится на этом ПК под защитой Windows. После входа приложение подключится к @"
                   + BOT + " и будет передавать ему найденные публичные аудиозаписи. Поиск за Stars отключён.", 10)

        def start():
            number, api_hash = api.get().strip(), secret.get().strip()
            if not re.fullmatch(r"[1-9][0-9]{0,9}",number) or int(number) >= 2**31 or not re.fullmatch(r"[a-fA-F0-9]{32}",api_hash):
                self.status.set("Проверь API ID и API Hash на странице приложения Telegram.")
                return
            self.connect({"id":int(number), "hash":api_hash, "session":""})

        self.button("Показать QR-код для входа", start)
        self.status_line()

    def connect(self, cfg):
        self.screen("Подключаю Telegram")
        self.status_line()
        self.stop.clear()
        self.logout = False
        self.worker = threading.Thread(target=self.worker_run, args=(cfg,), daemon=True)
        self.worker.start()

    def show_qr(self, matrix):
        self.screen("Отсканируй код в Telegram")
        self.label("На телефоне выбери отдельный аккаунт и открой «Настройки → Устройства → Подключить устройство».")
        scale = max(3, 300 // len(matrix))
        size = scale * len(matrix)
        canvas = tk.Canvas(self.frame, width=size, height=size, bg="white", highlightthickness=0)
        canvas.pack(pady=8)
        for y, row in enumerate(matrix):
            for x, bit in enumerate(row):
                if bit:
                    canvas.create_rectangle(x*scale, y*scale, (x+1)*scale, (y+1)*scale, fill="black", outline="")
        self.label("Код обновляется автоматически. Подтверди вход XINDEX Music только для отдельного аккаунта.", 10)
        self.button("Отменить", self.close)

    def ask_password(self):
        self.screen("Двухэтапная аутентификация")
        self.label("Введи облачный пароль Telegram. Он нужен только для этого входа.")
        field = ttk.Entry(self.frame, show="•")
        field.pack(fill="x", ipady=4)
        field.focus_set()

        def submit(*_):
            value = field.get()
            if value:
                self.password.put(value)
                self.screen("Проверяю вход")
                self.status_line()
        field.bind("<Return>", submit)
        self.button("Войти", submit)

    def ready(self):
        self.screen("Аккаунт подключён")
        self.label("Запускай поиск в чате с @" + BOT + ". Оставь это окно открытым, пока бот ищет музыку через аккаунт.")
        self.label("Пример запроса", 11, bold=True)
        self.label("/NovaAI Music dj peso montagem relaxante")
        self.status_line()
        self.button("Открыть бота", lambda: webbrowser.open("https://t.me/" + BOT))
        self.button("Отключить и выйти из аккаунта", self.signout)

    def signout(self):
        if messagebox.askyesno("XINDEX Music", "Завершить эту сессию Telegram и удалить данные входа с компьютера?"):
            self.logout = True
            self.close()

    def close(self):
        self.stop.set()
        if self.worker and self.worker.is_alive():
            self.root.withdraw()
            self.root.after(300, self.close)
        else:
            self.root.destroy()

    def poll(self):
        while not self.events.empty():
            kind, data = self.events.get()
            if kind == "qr":
                self.show_qr(data)
            elif kind == "password":
                self.ask_password()
            elif kind == "ready":
                self.ready()
            elif kind == "error":
                self.screen("Не удалось подключиться")
                self.label(data)
                self.button("Настроить подключение", self.setup)
            else:
                self.status.set(data)
        self.root.after(100, self.poll)

    def worker_run(self, cfg):
        try:
            asyncio.run(self.run(cfg))
        except errors.ApiIdInvalidError:
            self.events.put(("error", "Telegram отклонил API ID или API Hash. Проверь данные приложения."))
        except errors.FloodWaitError as exc:
            self.events.put(("error", "Telegram просит повторить вход через " + str(exc.seconds) + " с."))
        except Exception as exc:
            self.events.put(("error", "Проверь соединение и данные приложения Telegram. Тип ошибки — " + type(exc).__name__))

    async def login(self, client):
        while not self.stop.is_set():
            qr = await client.qr_login()
            image = qrcode.QRCode(border=4)
            image.add_data(qr.url)
            self.events.put(("qr",image.get_matrix()))
            try:
                await qr.wait()
                return
            except asyncio.TimeoutError:
                continue
            except errors.SessionPasswordNeededError:
                while not self.stop.is_set():
                    self.events.put(("password",None))
                    while self.password.empty() and not self.stop.is_set():
                        await asyncio.sleep(.2)
                    if self.stop.is_set():
                        return
                    try:
                        await client.sign_in(password=self.password.get())
                        return
                    except errors.PasswordHashInvalidError:
                        continue

    async def run(self, cfg):
        client = TelegramClient(StringSession(cfg["session"]),cfg["id"],cfg["hash"],
                                device_model="XINDEX Music", system_version="Windows",
                                flood_sleep_threshold=0, request_retries=1, connection_retries=2)
        user_id = None
        try:
            await client.connect()
            if not await client.is_user_authorized():
                auth = asyncio.create_task(self.login(client))
                while not auth.done() and not self.stop.is_set():
                    await asyncio.sleep(.25)
                if self.stop.is_set():
                    auth.cancel()
                    return
                await auth
            me = await client.get_me()
            if not me or me.bot:
                raise ValueError("Account type")
            user_id = me.id
            cfg["session"] = client.session.save()
            save("account.bin", cfg)
            bot = await client.get_entity("@" + BOT)
            if bot.id != BOT_ID or not bot.bot:
                raise ValueError("Bot identity")
            report = lambda text: self.events.put(("status",text))
            service = Search(client, report)
            client.add_event_handler(service.handle, events.NewMessage(incoming=True, from_users=bot))
            if cfg.get("started") != BOT_ID:
                await client.send_message(bot, "/start", silent=True)
                cfg["started"] = BOT_ID
                save("account.bin",cfg)
            self.events.put(("ready",None))
            last_status = None
            while not self.stop.is_set():
                healthy = client.is_connected() and time.monotonic() >= service.pause_until
                online = await asyncio.to_thread(pulse, user_id, healthy)
                if not online:
                    report("Ожидаю связи с сервером XINDEX. Подключение повторится автоматически.")
                elif healthy and last_status is not True:
                    report("XINDEX на связи. Можно искать треки.")
                last_status = online and healthy
                for _ in range(160 if last_status else 40):
                    if self.stop.is_set():
                        break
                    await asyncio.sleep(.25)
        finally:
            if user_id:
                await asyncio.to_thread(pulse, user_id, False)
            if self.logout:
                await client.log_out()
                (STORE / "account.bin").unlink(missing_ok=True)
            await client.disconnect()


if __name__ == "__main__":
    mutex = ctypes.windll.kernel32.CreateMutexW(None, False, "Local\\XindexMusicClient")
    if ctypes.windll.kernel32.GetLastError() == 183:
        messagebox.showinfo("XINDEX Music", "Приложение уже запущено.")
    else:
        App().root.mainloop()
