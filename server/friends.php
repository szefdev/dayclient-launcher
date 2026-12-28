<?php
/**
 * Serwer znajomych launchera DayClient: znajomi, czat i grupy.
 *
 * Wgraj ten plik na hosting jako /api/friends.php, czyli https://dayclient.eu/api/friends.php.
 * Wymaga PHP 7.4 lub nowszego z pdo_sqlite. Bazę danych zakłada sam w folderze friends-data.
 *
 * Gracz potwierdza konto tak jak przy wejściu na serwer Minecrafta: launcher zgłasza się do Mojang
 * z jednorazowym kodem, a ten plik pyta Mojang, czy to prawda. Token konta nigdy tu nie trafia.
 */
declare(strict_types=1);

const ONLINE_SECONDS = 90;
const SESSION_DAYS = 30;
const MESSAGE_DAYS = 90;
const MESSAGE_LENGTH = 500;
const PAGE = 50;
const MAX_FRIENDS = 200;
const MAX_INVITES = 30;
const MAX_GROUPS = 20;
const MAX_MEMBERS = 20;
const STATUSES = ['launcher', 'game'];
const POSES = ['stand', 'wave', 'hero', 'arms', 'sit'];

/** Błąd, który launcher pokazuje graczowi. Tłumaczy go po kodzie. */
class Problem extends Exception
{
    public string $reason;
    public int $status;

    public function __construct(string $reason, int $status = 400)
    {
        parent::__construct($reason);
        $this->reason = $reason;
        $this->status = $status;
    }
}

final class Friends
{
    private PDO $db;
    private string $me = '';

    public function __construct(PDO $db)
    {
        $this->db = $db;
    }

    public function run(array $in): array
    {
        $action = is_string($in['action'] ?? null) ? $in['action'] : '';
        if ($action === 'challenge') {
            return $this->challenge();
        }
        if ($action === 'login') {
            return $this->login($in);
        }
        $this->authenticate($in);
        switch ($action) {
            case 'sync': return $this->sync($in);
            case 'messages': return $this->messages($in);
            case 'send': return $this->send($in);
            case 'read': return $this->read($in);
            case 'invite': return $this->invite($in);
            case 'accept': return $this->accept($in);
            case 'unfriend': return $this->unfriend($in);
            case 'block': return $this->block($in);
            case 'unblock': return $this->unblock($in);
            case 'groupCreate': return $this->groupCreate($in);
            case 'groupRename': return $this->groupRename($in);
            case 'groupAdd': return $this->groupAdd($in);
            case 'groupRemove': return $this->groupRemove($in);
            case 'logout': return $this->logout($in);
        }
        throw new Problem('action');
    }

    // --- Logowanie ---

    private function challenge(): array
    {
        $this->query('DELETE FROM challenges WHERE created < ?', [time() - 300]);
        $ip = hash('sha256', $_SERVER['REMOTE_ADDR'] ?? '');
        if ($this->value('SELECT COUNT(*) FROM challenges WHERE ip = ?', [$ip]) >= 30) {
            throw new Problem('slow', 429);
        }
        $nonce = bin2hex(random_bytes(16));
        $this->query('INSERT INTO challenges (nonce, ip, created) VALUES (?, ?, ?)', [$nonce, $ip, time()]);
        return ['nonce' => $nonce];
    }

    private function login(array $in): array
    {
        $nonce = $this->text($in, 'nonce', 64);
        $name = $this->text($in, 'name', 16);
        if (!preg_match('/^\w{1,16}$/', $name)) {
            throw new Problem('login', 401);
        }
        $used = $this->query('DELETE FROM challenges WHERE nonce = ? AND created >= ?', [$nonce, time() - 300]);
        if ($used->rowCount() !== 1) {
            throw new Problem('login', 401);
        }
        $profile = mojangProfile($name, sha1('dayclient-friends:' . $nonce));
        if (!$profile) {
            throw new Problem('login', 401);
        }
        $this->query(
            'INSERT INTO users (id, name, skin, seen) VALUES (?, ?, ?, 0)
             ON CONFLICT (id) DO UPDATE SET name = excluded.name, skin = excluded.skin',
            [$profile['id'], $profile['name'], $profile['skin']]
        );
        $token = bin2hex(random_bytes(32));
        $this->query('DELETE FROM sessions WHERE created < ?', [time() - SESSION_DAYS * 86400]);
        $this->query('INSERT INTO sessions (hash, user, created) VALUES (?, ?, ?)', [hash('sha256', $token), $profile['id'], time()]);
        return ['token' => $token, 'id' => $profile['id']];
    }

    private function authenticate(array $in): void
    {
        $user = $this->value(
            'SELECT user FROM sessions WHERE hash = ? AND created >= ?',
            [hash('sha256', $this->text($in, 'token', 128)), time() - SESSION_DAYS * 86400]
        );
        if (!$user) {
            throw new Problem('session', 401);
        }
        $this->me = $user;
    }

    private function logout(array $in): array
    {
        $this->query('DELETE FROM sessions WHERE hash = ?', [hash('sha256', $this->text($in, 'token', 128))]);
        $this->query('UPDATE users SET seen = 0 WHERE id = ?', [$this->me]);
        return [];
    }

    // --- Stan ---

    private function sync(array $in): array
    {
        $status = in_array($in['status'] ?? null, STATUSES, true) ? $in['status'] : 'launcher';
        $pose = in_array($in['pose'] ?? null, POSES, true) ? $in['pose'] : 'stand';
        // Zapis tylko wtedy, gdy coś się zmieniło albo minęła chwila, bo pytania przychodzą co kilka sekund.
        $this->query(
            'UPDATE users SET seen = ?, status = ?, pose = ? WHERE id = ? AND (seen < ? OR status <> ? OR pose <> ?)',
            [time(), $status, $pose, $this->me, time() - 20, $status, $pose]
        );
        if (random_int(1, 500) === 1) {
            $this->query('DELETE FROM messages WHERE created < ?', [time() - MESSAGE_DAYS * 86400]);
        }

        $friends = [];
        $rows = $this->all(
            'SELECT u.id, u.name, u.skin, u.pose, u.status, u.seen, c.id AS chat FROM friends f
             JOIN users u ON u.id = CASE WHEN f.sender = :me THEN f.target ELSE f.sender END
             JOIN chats c ON c.pair = CASE WHEN f.sender < f.target THEN f.sender || f.target ELSE f.target || f.sender END
             WHERE f.accepted = 1 AND (f.sender = :me OR f.target = :me) ORDER BY u.name COLLATE NOCASE',
            ['me' => $this->me]
        );
        foreach ($rows as $row) {
            $online = (int) $row['seen'] >= time() - ONLINE_SECONDS;
            $friends[] = [
                'id' => $row['id'], 'name' => $row['name'], 'skin' => $row['skin'], 'pose' => $row['pose'],
                'status' => $online ? $row['status'] : 'offline',
            ] + $this->chatState((int) $row['chat']);
        }

        $groups = [];
        $rows = $this->all(
            'SELECT c.id, c.name, c.owner FROM chats c JOIN members m ON m.chat = c.id
             WHERE m.user = ? AND c.pair IS NULL ORDER BY c.name COLLATE NOCASE',
            [$this->me]
        );
        foreach ($rows as $row) {
            $groups[] = ['name' => $row['name'], 'owner' => $row['owner'], 'members' => $this->all(
                'SELECT u.id, u.name, u.skin FROM members m JOIN users u ON u.id = m.user WHERE m.chat = ? ORDER BY u.name COLLATE NOCASE',
                [$row['id']]
            )] + $this->chatState((int) $row['id']);
        }

        return [
            'me' => $this->me,
            'friends' => $friends,
            'groups' => $groups,
            'incoming' => $this->all('SELECT u.id, u.name, u.skin FROM friends f JOIN users u ON u.id = f.sender WHERE f.target = ? AND f.accepted = 0 ORDER BY f.created DESC', [$this->me]),
            'outgoing' => $this->all('SELECT u.id, u.name, u.skin FROM friends f JOIN users u ON u.id = f.target WHERE f.sender = ? AND f.accepted = 0 ORDER BY f.created DESC', [$this->me]),
            'blocked' => $this->all('SELECT u.id, u.name, u.skin FROM blocks b JOIN users u ON u.id = b.target WHERE b.user = ? ORDER BY u.name COLLATE NOCASE', [$this->me]),
        ];
    }

    private function chatState(int $chat): array
    {
        $member = $this->row('SELECT read_id, joined_id FROM members WHERE chat = ? AND user = ?', [$chat, $this->me]);
        $visible = 'chat = ? AND id > ? AND user NOT IN (SELECT target FROM blocks WHERE user = ?)';
        $last = $this->value("SELECT MAX(id) FROM messages WHERE $visible", [$chat, $member['joined_id'], $this->me]);
        $unread = $this->value(
            "SELECT COUNT(*) FROM messages WHERE $visible AND user <> ?",
            [$chat, max((int) $member['read_id'], (int) $member['joined_id']), $this->me, $this->me]
        );
        return ['chat' => $chat, 'last' => (int) $last, 'unread' => (int) $unread];
    }

    // --- Czat ---

    private function messages(array $in): array
    {
        $chat = $this->myChat($in);
        $before = (int) ($in['before'] ?? 0);
        $rows = $this->all(
            'SELECT m.id, m.user, u.name, u.skin, m.text, m.created FROM messages m JOIN users u ON u.id = m.user
             WHERE m.chat = ? AND m.id > ? AND m.id > ? AND (? = 0 OR m.id < ?)
             AND m.user NOT IN (SELECT target FROM blocks WHERE user = ?) ORDER BY m.id DESC LIMIT ' . (PAGE + 1),
            [$chat['id'], $chat['joined_id'], (int) ($in['after'] ?? 0), $before, $before, $this->me]
        );
        $more = count($rows) > PAGE;
        return ['messages' => array_reverse(array_slice($rows, 0, PAGE)), 'more' => $more];
    }

    private function send(array $in): array
    {
        $chat = $this->myChat($in);
        if ($chat['pair'] !== null && !$this->areFriends($this->me, str_replace($this->me, '', $chat['pair']))) {
            throw new Problem('not_friend', 403);
        }
        $text = $this->text($in, 'text', MESSAGE_LENGTH);
        if ($this->value('SELECT COUNT(*) FROM messages WHERE user = ? AND created > ?', [$this->me, time() - 10]) >= 10) {
            throw new Problem('slow', 429);
        }
        $this->query('INSERT INTO messages (chat, user, text, created) VALUES (?, ?, ?, ?)', [$chat['id'], $this->me, $text, time()]);
        $id = (int) $this->db->lastInsertId();
        $this->query('UPDATE members SET read_id = ? WHERE chat = ? AND user = ?', [$id, $chat['id'], $this->me]);
        return ['id' => $id];
    }

    private function read(array $in): array
    {
        $chat = $this->myChat($in);
        $this->query('UPDATE members SET read_id = MAX(read_id, ?) WHERE chat = ? AND user = ?', [(int) ($in['last'] ?? 0), $chat['id'], $this->me]);
        return [];
    }

    private function myChat(array $in): array
    {
        $chat = $this->row(
            'SELECT c.id, c.pair, c.owner, m.joined_id FROM chats c JOIN members m ON m.chat = c.id WHERE c.id = ? AND m.user = ?',
            [(int) ($in['chat'] ?? 0), $this->me]
        );
        if (!$chat) {
            throw new Problem('no_chat', 404);
        }
        return $chat;
    }

    // --- Znajomi ---

    private function invite(array $in): array
    {
        $user = $this->row('SELECT id FROM users WHERE name = ? COLLATE NOCASE ORDER BY seen DESC LIMIT 1', [$this->text($in, 'name', 16)]);
        if (!$user) {
            throw new Problem('no_player', 404);
        }
        $target = $user['id'];
        if ($target === $this->me) {
            throw new Problem('self');
        }
        if ($this->value('SELECT 1 FROM blocks WHERE (user = ? AND target = ?) OR (user = ? AND target = ?)', [$this->me, $target, $target, $this->me])) {
            throw new Problem('unavailable', 403);
        }
        $link = $this->row('SELECT * FROM friends WHERE (sender = ? AND target = ?) OR (sender = ? AND target = ?)', [$this->me, $target, $target, $this->me]);
        if ($link && $link['accepted']) {
            throw new Problem('already_friend');
        }
        if ($link && $link['sender'] === $this->me) {
            throw new Problem('already_invited');
        }
        if ($link) {
            return $this->accept(['id' => $target]);
        }
        if ($this->value('SELECT COUNT(*) FROM friends WHERE sender = ? AND accepted = 0', [$this->me]) >= MAX_INVITES) {
            throw new Problem('too_many');
        }
        $this->query('INSERT INTO friends (sender, target, accepted, created) VALUES (?, ?, 0, ?)', [$this->me, $target, time()]);
        return ['accepted' => false];
    }

    private function accept(array $in): array
    {
        $sender = $this->text($in, 'id', 32);
        foreach ([$this->me, $sender] as $user) {
            if ($this->value('SELECT COUNT(*) FROM friends WHERE accepted = 1 AND (sender = ? OR target = ?)', [$user, $user]) >= MAX_FRIENDS) {
                throw new Problem('too_many');
            }
        }
        $done = $this->query('UPDATE friends SET accepted = 1 WHERE sender = ? AND target = ? AND accepted = 0', [$sender, $this->me]);
        if ($done->rowCount() !== 1) {
            throw new Problem('no_invite', 404);
        }
        $pair = strcmp($this->me, $sender) < 0 ? $this->me . $sender : $sender . $this->me;
        $this->query('INSERT OR IGNORE INTO chats (pair) VALUES (?)', [$pair]);
        $chat = (int) $this->value('SELECT id FROM chats WHERE pair = ?', [$pair]);
        $this->query('INSERT OR IGNORE INTO members (chat, user) VALUES (?, ?), (?, ?)', [$chat, $this->me, $chat, $sender]);
        return ['accepted' => true];
    }

    /** Usuwa znajomego, odrzuca zaproszenie albo cofa własne. */
    private function unfriend(array $in): array
    {
        $other = $this->text($in, 'id', 32);
        $this->query('DELETE FROM friends WHERE (sender = ? AND target = ?) OR (sender = ? AND target = ?)', [$this->me, $other, $other, $this->me]);
        return [];
    }

    private function block(array $in): array
    {
        $other = $this->text($in, 'id', 32);
        if ($other === $this->me || !$this->value('SELECT 1 FROM users WHERE id = ?', [$other])) {
            throw new Problem('no_player', 404);
        }
        $this->unfriend($in);
        $this->query('INSERT OR IGNORE INTO blocks (user, target) VALUES (?, ?)', [$this->me, $other]);
        return [];
    }

    private function unblock(array $in): array
    {
        $this->query('DELETE FROM blocks WHERE user = ? AND target = ?', [$this->me, $this->text($in, 'id', 32)]);
        return [];
    }

    private function areFriends(string $a, string $b): bool
    {
        return (bool) $this->value('SELECT 1 FROM friends WHERE accepted = 1 AND ((sender = ? AND target = ?) OR (sender = ? AND target = ?))', [$a, $b, $b, $a]);
    }

    // --- Grupy ---

    private function groupCreate(array $in): array
    {
        $name = $this->text($in, 'name', 32);
        if ($this->value('SELECT COUNT(*) FROM chats WHERE owner = ?', [$this->me]) >= MAX_GROUPS) {
            throw new Problem('too_many');
        }
        $this->query('INSERT INTO chats (name, owner) VALUES (?, ?)', [$name, $this->me]);
        $chat = (int) $this->db->lastInsertId();
        $this->query('INSERT INTO members (chat, user) VALUES (?, ?)', [$chat, $this->me]);
        foreach (is_array($in['ids'] ?? null) ? $in['ids'] : [] as $id) {
            $this->groupAdd(['chat' => $chat, 'id' => $id]);
        }
        return ['chat' => $chat];
    }

    private function groupRename(array $in): array
    {
        $chat = $this->myGroup($in, true);
        $this->query('UPDATE chats SET name = ? WHERE id = ?', [$this->text($in, 'name', 32), $chat['id']]);
        return [];
    }

    private function groupAdd(array $in): array
    {
        $chat = $this->myGroup($in, true);
        $friend = $this->text($in, 'id', 32);
        if (!$this->areFriends($this->me, $friend)) {
            throw new Problem('not_friend', 403);
        }
        if ($this->value('SELECT COUNT(*) FROM members WHERE chat = ?', [$chat['id']]) >= MAX_MEMBERS) {
            throw new Problem('too_many');
        }
        // Nowa osoba widzi tylko wiadomości wysłane po jej dodaniu.
        $this->query(
            'INSERT OR IGNORE INTO members (chat, user, joined_id) VALUES (?, ?, (SELECT COALESCE(MAX(id), 0) FROM messages))',
            [$chat['id'], $friend]
        );
        return [];
    }

    /** Właściciel usuwa dowolną osobę, a każdy może wyjść sam. */
    private function groupRemove(array $in): array
    {
        $user = $this->text($in, 'id', 32);
        $chat = $this->myGroup($in, $user !== $this->me);
        $this->query('DELETE FROM members WHERE chat = ? AND user = ?', [$chat['id'], $user]);
        $next = $this->value('SELECT user FROM members WHERE chat = ? ORDER BY rowid LIMIT 1', [$chat['id']]);
        if (!$next) {
            $this->query('DELETE FROM messages WHERE chat = ?', [$chat['id']]);
            $this->query('DELETE FROM chats WHERE id = ?', [$chat['id']]);
        } elseif ($user === $chat['owner']) {
            $this->query('UPDATE chats SET owner = ? WHERE id = ?', [$next, $chat['id']]);
        }
        return [];
    }

    private function myGroup(array $in, bool $asOwner): array
    {
        $chat = $this->myChat($in);
        if ($chat['pair'] !== null) {
            throw new Problem('no_chat', 404);
        }
        if ($asOwner && $chat['owner'] !== $this->me) {
            throw new Problem('not_owner', 403);
        }
        return $chat;
    }

    // --- Pomocnicze ---

    /** Tekst od gracza bez znaków sterujących. Pusty albo za długi to błąd. */
    private function text(array $in, string $key, int $max): string
    {
        $value = $in[$key] ?? null;
        $clean = is_string($value) ? preg_replace('/[^\P{C}\n\x{200D}]/u', '', $value) : null;
        $clean = trim((string) $clean);
        if ($clean === '' || preg_match_all('/./su', $clean) > $max) {
            throw new Problem('text');
        }
        return $clean;
    }

    private function query(string $sql, array $values = []): PDOStatement
    {
        $statement = $this->db->prepare($sql);
        foreach ($values as $key => $value) {
            // Liczby muszą zostać liczbami, bo SQLite nie porównuje z nimi tekstu.
            $statement->bindValue(is_int($key) ? $key + 1 : $key, $value, is_int($value) ? PDO::PARAM_INT : PDO::PARAM_STR);
        }
        $statement->execute();
        return $statement;
    }

    private function all(string $sql, array $values = []): array
    {
        return $this->query($sql, $values)->fetchAll();
    }

    private function row(string $sql, array $values = []): ?array
    {
        return $this->query($sql, $values)->fetch() ?: null;
    }

    private function value(string $sql, array $values = [])
    {
        return $this->query($sql, $values)->fetchColumn();
    }
}

/** Pyta Mojang, czy gracz o tym nicku właśnie potwierdził ten kod. */
function mojangProfile(string $name, string $serverId): ?array
{
    $base = getenv('DAYCLIENT_SESSION_SERVER') ?: 'https://sessionserver.mojang.com';
    $url = $base . '/session/minecraft/hasJoined?' . http_build_query(['username' => $name, 'serverId' => $serverId]);
    if (function_exists('curl_init')) {
        $curl = curl_init($url);
        curl_setopt_array($curl, [CURLOPT_RETURNTRANSFER => true, CURLOPT_TIMEOUT => 8]);
        $body = curl_exec($curl);
    } else {
        $body = @file_get_contents($url, false, stream_context_create(['http' => ['timeout' => 8]]));
    }
    $data = is_string($body) ? json_decode($body, true) : null;
    if (!is_array($data) || !preg_match('/^[0-9a-f]{32}$/', $data['id'] ?? '')) {
        return null;
    }
    $skin = null;
    foreach ($data['properties'] ?? [] as $property) {
        if (($property['name'] ?? '') === 'textures') {
            $textures = json_decode((string) base64_decode($property['value'] ?? ''), true);
            $url = str_replace('http://', 'https://', (string) ($textures['textures']['SKIN']['url'] ?? ''));
            $skin = preg_match('~^https://textures\.minecraft\.net/texture/[0-9a-f]+$~', $url) ? $url : null;
        }
    }
    return ['id' => $data['id'], 'name' => $data['name'], 'skin' => $skin];
}

function openDatabase(): PDO
{
    $folder = getenv('DAYCLIENT_FRIENDS_DATA') ?: __DIR__ . '/friends-data';
    if (!is_dir($folder) && !@mkdir($folder, 0700, true) && !is_dir($folder)) {
        throw new RuntimeException("Nie można utworzyć folderu $folder");
    }
    // Losowa nazwa chroni bazę także tam, gdzie serwer nie czyta .htaccess.
    $file = glob("$folder/*.sqlite")[0] ?? null;
    if (!$file) {
        $lock = fopen("$folder/.lock", 'c');
        flock($lock, LOCK_EX);
        file_put_contents("$folder/.htaccess", "Require all denied\n");
        file_put_contents("$folder/index.html", '');
        $file = glob("$folder/*.sqlite")[0] ?? "$folder/" . bin2hex(random_bytes(16)) . '.sqlite';
        touch($file);
        flock($lock, LOCK_UN);
    }
    $db = new PDO("sqlite:$file", null, null, [
        PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION, PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC, PDO::ATTR_TIMEOUT => 8,
    ]);
    if ((int) $db->query('PRAGMA user_version')->fetchColumn() < 1) {
        $db->exec('BEGIN IMMEDIATE');
        $db->exec("
            CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, name TEXT NOT NULL, skin TEXT, pose TEXT NOT NULL DEFAULT 'stand', status TEXT NOT NULL DEFAULT 'launcher', seen INTEGER NOT NULL);
            CREATE INDEX IF NOT EXISTS users_name ON users (name COLLATE NOCASE);
            CREATE TABLE IF NOT EXISTS challenges (nonce TEXT PRIMARY KEY, ip TEXT NOT NULL, created INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, user TEXT NOT NULL, created INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS friends (sender TEXT NOT NULL, target TEXT NOT NULL, accepted INTEGER NOT NULL, created INTEGER NOT NULL, PRIMARY KEY (sender, target));
            CREATE INDEX IF NOT EXISTS friends_target ON friends (target);
            CREATE TABLE IF NOT EXISTS blocks (user TEXT NOT NULL, target TEXT NOT NULL, PRIMARY KEY (user, target));
            CREATE TABLE IF NOT EXISTS chats (id INTEGER PRIMARY KEY AUTOINCREMENT, pair TEXT UNIQUE, name TEXT, owner TEXT);
            CREATE TABLE IF NOT EXISTS members (chat INTEGER NOT NULL, user TEXT NOT NULL, read_id INTEGER NOT NULL DEFAULT 0, joined_id INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (chat, user));
            CREATE INDEX IF NOT EXISTS members_user ON members (user);
            CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, chat INTEGER NOT NULL, user TEXT NOT NULL, text TEXT NOT NULL, created INTEGER NOT NULL);
            CREATE INDEX IF NOT EXISTS messages_chat ON messages (chat, id);
            CREATE INDEX IF NOT EXISTS messages_user ON messages (user, created);
            PRAGMA user_version = 1;
        ");
        $db->exec('COMMIT');
    }
    return $db;
}

header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store');
$db = null;
try {
    if (($_SERVER['REQUEST_METHOD'] ?? '') !== 'POST') {
        // Otwarcie adresu w przeglądarce pokazuje, czy serwer działa.
        openDatabase();
        echo json_encode(['ok' => true, 'service' => 'dayclient-friends']);
        exit;
    }
    $in = json_decode((string) file_get_contents('php://input', false, null, 0, 65536), true);
    $db = openDatabase();
    $action = is_array($in) ? ($in['action'] ?? '') : '';
    // Logowanie czeka na Mojang, więc nie może w tym czasie blokować bazy innym.
    $write = !in_array($action, ['sync', 'messages', 'login', 'challenge'], true);
    if ($write) {
        $db->exec('BEGIN IMMEDIATE');
    }
    $data = (new Friends($db))->run(is_array($in) ? $in : []);
    if ($write) {
        $db->exec('COMMIT');
    }
    echo json_encode(['data' => (object) $data], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR);
} catch (Problem $e) {
    http_response_code($e->status);
    echo json_encode(['error' => $e->reason]);
} catch (Throwable $e) {
    error_log('dayclient-friends: ' . $e->getMessage());
    http_response_code(500);
    echo json_encode(['error' => 'server']);
}
