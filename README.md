# DayClient Launcher

Launcher Minecrafta 1.21.11 (Fabric) z modem DayClient. Sam pobiera Javę, grę, Fabric i Fabric API.
Do gry potrzebne jest konto Microsoft z kupionym Minecraftem Java.

## Nowa wersja z plikiem exe

1. Na GitHubie wejdź w **Releases → Draft a new release**.
2. W **Choose a tag** wpisz nowy numer, np. `v1.0.1`, i wybierz **Create new tag**.
3. Kliknij **Publish release**. Po kilku minutach w wydaniu pojawi się `DayClient-Launcher-Setup-1.0.1.exe`.

Launchery graczy (od wydania z automatyczną aktualizacją) same wykryją nowe wydanie, pobiorą je i uruchomią się ponownie. Warunki:
repozytorium jest publiczne, numer jest wyższy od poprzedniego, a wydanie nie jest oznaczone jako „pre-release”.
Nie usuwaj z wydania pliku `latest.yml`, bo z niego launcher odczytuje numer wersji.

Exe na próbę, bez wydania: **Actions → Zbuduj exe → Run workflow**.

## Nowa wersja moda

Podmień plik w `resources/mods/` (musi tam być dokładnie jeden `.jar`) i zrób nową wersję.

## Konta

Kliknij nick pod postacią w lobby, żeby dodać kolejne konto, przełączyć się albo wylogować. Gra uruchamia się na wybranym koncie.

## Lobby, znajomi, czat i rozmowy głosowe

W lobby stoi skin wybranego konta. Można go obracać myszą i zmieniać mu pozę, a obok stają dwaj dostępni znajomi.

Znajomi, czat i rozmowy działają bez żadnego serwera DayClient. Launchery łączą się bezpośrednio przez WebRTC, który szyfruje
czat i głos.

1. Jedna osoba kopiuje swój kod w **Znajomi → Połącz się ze znajomym** i wysyła go drugiej, np. na Discordzie.
2. Druga wkleja go w tym samym oknie i odsyła kod odpowiedzi.
3. Pierwsza wkleja odpowiedź. Nick obu stron potwierdza Mojang, tak jak przy wejściu na serwer gry.

- Po zamknięciu launchera trzeba połączyć się od nowa. Znajomi, grupy i historia zostają.
- Grupą zarządza jej założyciel. Gdy jest połączony z członkami, jego launcher łączy ich też ze sobą, bez kodów.
- Wiadomość do niepołączonej osoby czeka u nadawcy do następnego połączenia.
- Lista znajomych i 500 ostatnich wiadomości z rozmowy leżą zaszyfrowane na komputerze gracza, w `chats` w folderze launchera.
- Kod zawiera adres IP. Znajomi i osoby z grupy, do której gracz dołączył, mogą poznać jego adres.
- Swój adres launcher sprawdza na publicznych serwerach STUN Google i Cloudflare.
- Nie ma serwera pośredniczącego (TURN), więc w części sieci, np. komórkowych, połączenie się nie uda.

Wersja 1.8 używała `friends.php` na dayclient.eu. Można usunąć z hostingu ten plik i folder `friends-data`.

## Mody

Launcher przyjmuje mody z Modrinth i z plików `.jar`. Brakujące zależności dociąga sam z Modrinth.
Plików, które nie są modami na Fabric 1.21.11, nie dodaje. Aktualizacja pomija mody, których nowa wersja
kłóci się z innymi zainstalowanymi.

**Przenieś z innego launchera** kopiuje mody z Minecraft Launchera, Modrinth App, CurseForge, Prism Launchera, PolyMC,
MultiMC, GDLaunchera i ATLaunchera albo ze wskazanego folderu. Mody na inną wersję gry zamienia na wersje dla 1.21.11.

## Aktualności i panel admina

Panel otwiera się skrótem **F2 + W** i hasłem. Za pierwszym razem prosi o token GitHuba z dostępem tylko do tego
repozytorium i uprawnieniem **Contents: Read and write**. Token zostaje zaszyfrowany na komputerze admina.
Kod launchera jest publiczny, więc samo hasło nie daje prawa do publikowania. Decyduje o nim token.

Wpisy są w `news/news.json` na gałęzi `main`, a zdjęcia obok. Gracze widzą zmiany po kilku minutach, bez nowej wersji launchera.

## Status na Discordzie

Launcher pokazuje na profilu gracza, czy jest w launcherze, w menu gry, we własnym świecie czy na serwerze. Widać tylko domeny,
adresy IP są ukryte. Gracz może to wyłączyć w Ustawieniach. Nazwa i numer aplikacji (`CLIENT_ID` w `src/main/discord.js`)
pochodzą z https://discord.com/developers/applications. Bez numeru status jest wyłączony.

## Języki

Launcher działa po polsku i po angielsku. Nowy gracz dostaje język systemu, a zmienia go w Ustawieniach.
Tłumaczenia są w `src/renderer/i18n.js`: kluczem jest polski tekst z kodu. Test przerywa się, gdy nowy tekst nie ma tłumaczenia.

## Praca nad kodem

```
npm install
npm start        # uruchamia launcher
npm test         # testy
npm run dist     # buduje exe (na Windows)
node scripts/smoke.js /tmp/test   # prawdziwy start gry w trybie demo
```

- `src/main/game.js` pobiera grę i buduje komendę startową
- `src/main/mods.js` obsługuje mody i Modrinth
- `src/main/jar.js` czyta wymagania zapisane w pliku moda
- `src/main/github.js` zapisuje w repozytorium treści z panelu admina
- `src/main/friends.js` łączy się z serwerem znajomych, a `server/friends.php` to ten serwer
- `src/main/news.js` obsługuje aktualności
- `src/main/discord.js` wysyła status do Discorda
- `src/main/place.js` rozpoznaje, gdzie jest gracz
- `src/main/launchers.js` znajduje instancje innych launcherów
- `src/main/relocate.js` przenosi pliki gry do innego folderu
- `src/renderer/stage.js` rysuje postacie w lobby
- `src/renderer/friends.js` to okno znajomych, czatu i grup
- `src/renderer/scene.js` rysuje tło z porą dnia
- `src/main/accounts.js` pamięta zapisane konta
- `src/main/auth.js` obsługuje logowanie Microsoft
- `build/logo.svg` to logo; po zmianie uruchom `python3 scripts/make-logo.py`

Pliki gry są w `%APPDATA%\.dayclient`, chyba że gracz zmieni folder w ustawieniach. Ustawienia, konto i logi
zawsze zostają w `%APPDATA%\.dayclient`.

## Logowanie

Launcher używa identyfikatora oficjalnego launchera Minecrafta (`CLIENT_ID` w `src/main/auth.js`), tak jak
biblioteka MSMC. Microsoft może to kiedyś zablokować. Własny identyfikator wymaga rejestracji aplikacji
w Azure i zgody Mojang: https://aka.ms/mce-reviewappid
