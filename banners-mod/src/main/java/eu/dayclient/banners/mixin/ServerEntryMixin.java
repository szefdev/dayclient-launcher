package eu.dayclient.banners.mixin;

import eu.dayclient.banners.Banners;
import net.minecraft.client.gui.GuiGraphics;
import net.minecraft.client.gui.layouts.LayoutElement;
import net.minecraft.client.gui.screens.multiplayer.ServerSelectionList;
import net.minecraft.client.multiplayer.ServerData;
import org.spongepowered.asm.mixin.Final;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.Shadow;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

/** Rysuje baner pod nazwą, opisem i ikoną serwera. */
@Mixin(ServerSelectionList.OnlineServerEntry.class)
abstract class ServerEntryMixin {
	@Shadow
	@Final
	private ServerData serverData;

	@Inject(method = "renderContent", at = @At("HEAD"))
	private void dayclient$banner(GuiGraphics graphics, int mouseX, int mouseY, boolean hovered, float delta, CallbackInfo ci) {
		// Piksel odstępu zostawia widoczną ramkę zaznaczonego serwera.
		LayoutElement row = (LayoutElement) this;
		Banners.draw(graphics, serverData.ip, row.getX() + 1, row.getY() + 1, row.getWidth() - 2, row.getHeight() - 2);
	}
}
