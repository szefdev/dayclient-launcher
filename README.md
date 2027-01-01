# DayClient Launcher

Launcher Minecrafta 1.21.11 (Fabric) z modem DayClient i instancjami od 1.20.1 do 1.21.11. Sam pobiera Javę, grę, Fabric i Fabric API.
Do gry potrzebne jest konto Microsoft z kupionym Minecraftem Java.

## Nowa wersja na Windowsa, macOS i Linuxa

1. Na GitHubie wejdź w **Releases → Draft a new release**.
2. W **Choose a tag** wpisz nowy numer, np. `v1.0.1`, i wybierz **Create new tag**.
3. Kliknij **Publish release**. Po kilku minutach w wydaniu pojawią się pliki:

| System | Plik | Nowe wersje |
| --- | --- | --- |
| Windows | `DayClient-Launcher-Setup-1.0.1.exe` | same |
| macOS (Apple Silicon i Intel) | `DayClient-Launcher-1.0.1-macOS.dmg` | launcher pokazuje przycisk **Pobierz** |
| Linux, każda dystrybucja | `DayClient-Launcher-Linux.AppImage` | same |
| Ubuntu, Debian, Mint | `DayClient-Launcher-1.0.1-Linux.deb` | launcher pokazuje przycisk **Pobierz** |

Wersja na macOS nie ma płatnego podpisu Apple, więc system blokuje pierwsze uruchomienie. Gracz przeciąga launcher do **Aplikacji**, próbuje go
otworzyć, a potem w **Ustawienia systemowe → Prywatność i ochrona** klika **Otwórz mimo to**. Na Linuksie plik AppImage trzeba najpierw
oznaczyć jako wykonywalny.

Launchery na Windowsie i z pliku AppImage same wykryją nowe wydanie, pobiorą je i uruchomią się ponownie. Warunki:
repozytorium jest publiczne, numer jest wyższy od poprzedniego, a wydanie nie jest oznaczone jako „pre-release”.
Nie usuwaj z wydania plików `latest.yml`, `latest-mac.yml` i `latest-linux.yml`, bo z nich launcher odczytuje numer wersji.

Instalatory na próbę, bez wydania: **Actions → Zbuduj instalatory → Run workflow**.

## Nowa wersja moda

Podmień plik w `resources/mods/` (musi tam być dokładnie jeden `.jar`) i zrób nową wersję.

## Konta

Kliknij nick pod postacią w lobby, żeby dodać kolejne konto, przełączyć się albo wylogować. Gra uruchamia się na wybranym koncie.

## Instancje

Każda instancja ma osobne światy, mody i ustawienia, a pliki gry i Java są wspólne. Instancja DayClient jest zawsze i zostaje w folderze
`instance/`, a pozostałe są w `instances/`. Mod DayClient dostają tylko instancje 1.21.11. Inne wersje uruchamiają się z Fabric i Fabric API.
Lista wersji jest w `src/main/instances.js`. Usunięta instancja trafia do kosza.

## Skiny

Zakładka **Skiny** przechowuje skiny z plików `.png` i pobrane po nicku gracza. **Załóż** ustawia skin na koncie Microsoft, więc widzą go
wszyscy gracze. Poprzedni skin zostaje w zakładce. Inni zobaczą zmianę po ponownym wejściu na serwer.

## Szybki start

Launcher sprawdza wszystkie pliki gry raz na dobę, po nieudanym starcie i przy **Napraw pliki**. W pozostałych przypadkach startuje od razu.
Raz po pobraniu Javy tworzy też jej archiwum klas (`-Xshare:dump`), którego wersja Mojangu nie ma.

## Lobby

Tłem lobby jest wioska nad jeziorem z Minecrafta, inna o świcie, w dzień, o zmierzchu i w nocy. Stoją w niej zapisane konta, najwyżej pięć.
Kliknięcie postaci z tyłu wybiera jej konto, a kliknięcie wybranej przechodzi do następnego. Wybraną postać można obracać myszą.

Zdjęcia w `src/renderer/world/` zrobiono w grze 1.21.11. Po podmianie na inne ujęcie wpisz jego kamerę do `PHOTO` w `src/renderer/stage.js`.

## Mody

Launcher przyjmuje mody z Modrinth i z plików `.jar`. Brakujące zależności dociąga sam z Modrinth.
Plików, które nie są modami na Fabric w wersji wybranej instancji, nie dodaje. Aktualizacja pomija mody, których nowa wersja
kłóci się z innymi zainstalowanymi.

Z Modrinth można też dodawać resource packi, które od razu włączają się w grze, i modpacki. Modpack jest najwyżej jeden naraz,
a jego usunięcie przywraca mody i pliki gracza sprzed instalacji.

**Przenieś z innego launchera** kopiuje mody z Minecraft Launchera, Modrinth App, CurseForge, Prism Launchera, PolyMC,
MultiMC, GDLaunchera i ATLaunchera albo ze wskazanego folderu. Mody na inną wersję gry zamienia na wersje dla wybranej instancji.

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
npm run dist     # buduje exe (na Windows), a dist:mac i dist:linux pozostałe instalatory
node scripts/test-app.js <plik launchera>   # otwiera zbudowany launcher i robi zrzut ekranu
node scripts/smoke.js /tmp/test   # prawdziwy start gry w trybie demo
```

- `src/main/game.js` pobiera grę i buduje komendę startową
- `src/main/mods.js` obsługuje mody i Modrinth
- `src/main/resourcepacks.js` i `src/main/modpack.js` obsługują resource packi i modpacki
- `src/main/jar.js` czyta wymagania zapisane w pliku moda
- `src/main/github.js` zapisuje w repozytorium treści z panelu admina
- `src/main/instances.js` pamięta instancje
- `src/main/wardrobe.js` przechowuje i zakłada skiny
- `src/main/skins.js` pobiera skiny do lobby
- `src/main/news.js` obsługuje aktualności
- `src/main/discord.js` wysyła status do Discorda
- `src/main/place.js` rozpoznaje, gdzie jest gracz
- `src/main/launchers.js` znajduje instancje innych launcherów
- `src/main/relocate.js` przenosi pliki gry do innego folderu
- `src/renderer/stage.js` rysuje postacie w lobby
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
