package eu.dayclient.banners;

import com.mojang.blaze3d.platform.NativeImage;
import com.mojang.blaze3d.systems.RenderSystem;
import com.mojang.blaze3d.textures.FilterMode;
import net.minecraft.client.renderer.texture.DynamicTexture;

/** Obraz skalowany płynnie, a nie do ostrych pikseli jak reszta interfejsu gry. */
final class BannerTexture extends DynamicTexture {
	BannerTexture(String name, NativeImage image) {
		super(() -> name, image);
		sampler = RenderSystem.getSamplerCache().getClampToEdge(FilterMode.LINEAR);
	}
}
