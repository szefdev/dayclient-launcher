package eu.dayclient.banners;

import com.google.gson.Gson;
import com.mojang.blaze3d.platform.NativeImage;
import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse.BodyHandlers;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.regex.Pattern;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.GuiGraphics;
import net.minecraft.client.renderer.RenderPipelines;
import net.minecraft.resources.Identifier;
import net.minecraft.util.Util;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * Banery z panelu admina launchera. Adres folderu z plikiem banners.json i obrazami podaje launcher,
 * a bez launchera mod używa domyślnego.
 * Pola zmienia tylko wątek renderowania, a pobieranie idzie w tle.
 */
public final class Banners {
	private static final Logger LOGGER = LoggerFactory.getLogger("DayClient Banery");
	private static final String BASE = System.getProperty("dayclient.banners",
		"https://raw.githubusercontent.com/szefdev/dayclient-launcher/main/banners/");
	private static final Pattern IMAGE = Pattern.compile("[\\w-]+\\.png");
	private static final long REFRESH_MS = 5 * 60_000;
	private static final int SHADE = 0x66000000;

	private static HttpClient http;
	private static Map<String, String> images = Map.of();
	/** Pusta wartość oznacza, że obraz się pobiera albo nie udało się go pobrać. */
	private static final Map<String, BannerTexture> textures = new HashMap<>();
	private static long nextRefresh;

	private Banners() {
	}

	private record Entry(String ip, String image) {
	}

	public static void draw(GuiGraphics graphics, String ip, int x, int y, int width, int height) {
		refresh();
		String image = find(normalize(ip));
		if (image == null) return;
		if (!textures.containsKey(image)) load(image);
		BannerTexture texture = textures.get(image);
		if (texture == null) return;

		// Wypełnia cały wpis i przycina nadmiar, żeby baner się nie rozciągał.
		int w = texture.getPixels().getWidth();
		int h = texture.getPixels().getHeight();
		int cropW = Math.min(w, h * width / height);
		int cropH = Math.min(h, w * height / width);
		graphics.blit(RenderPipelines.GUI_TEXTURED, id(image), x, y, (w - cropW) / 2f, (h - cropH) / 2f, width, height, cropW, cropH, w, h);
		graphics.fill(x, y, x + width, y + height, SHADE);
	}

	/** Baner dla banansmp.pl pasuje też do mc.banansmp.pl, chyba że ten adres ma własny. */
	private static String find(String ip) {
		String image = images.get(ip);
		if (image != null) return image;
		String host = ip.replaceFirst(":\\d+$", "");
		for (int dot = host.indexOf('.'); dot >= 0; dot = host.indexOf('.', dot + 1)) {
			image = images.get(host.substring(dot + 1));
			if (image != null) return image;
		}
		return null;
	}

	private static void refresh() {
		long now = Util.getMillis();
		if (now < nextRefresh) return;
		nextRefresh = now + REFRESH_MS;
		download("banners.json").thenApply(Banners::parse).whenCompleteAsync((list, error) -> {
			if (error == null) images = list;
			else LOGGER.warn("Nie udało się pobrać listy banerów: {}", error.toString());
		}, Minecraft.getInstance());
	}

	private static Map<String, String> parse(byte[] json) {
		Map<String, String> result = new HashMap<>();
		for (Entry entry : new Gson().fromJson(new String(json, StandardCharsets.UTF_8), Entry[].class)) {
			if (entry != null && entry.ip != null && entry.image != null && IMAGE.matcher(entry.image).matches()) {
				result.put(normalize(entry.ip), entry.image);
			}
		}
		return result;
	}

	private static void load(String image) {
		textures.put(image, null);
		download(image).thenApply(Banners::decode).whenCompleteAsync((pixels, error) -> {
			if (error != null) {
				LOGGER.warn("Nie udało się pobrać banera {}: {}", image, error.toString());
				return;
			}
			BannerTexture texture = new BannerTexture(image, pixels);
			Minecraft.getInstance().getTextureManager().register(id(image), texture);
			textures.put(image, texture);
		}, Minecraft.getInstance());
	}

	private static NativeImage decode(byte[] png) {
		try {
			return NativeImage.read(png);
		} catch (IOException e) {
			throw new IllegalArgumentException(e);
		}
	}

	private static CompletableFuture<byte[]> download(String file) {
		if (http == null) http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(10)).build();
		HttpRequest request = HttpRequest.newBuilder(URI.create(BASE + file)).timeout(Duration.ofSeconds(30)).build();
		return http.sendAsync(request, BodyHandlers.ofByteArray()).thenApply(response -> {
			if (response.statusCode() != 200) throw new IllegalStateException("HTTP " + response.statusCode());
			return response.body();
		});
	}

	private static Identifier id(String image) {
		return Identifier.fromNamespaceAndPath("dayclient-banners", image.toLowerCase(Locale.ROOT));
	}

	/** Ten sam adres bez wielkich liter, domyślnego portu i kropki na końcu. Tak samo robi launcher. */
	private static String normalize(String ip) {
		return ip.trim().toLowerCase(Locale.ROOT).replaceFirst(":25565$", "").replaceFirst("\\.$", "");
	}
}
