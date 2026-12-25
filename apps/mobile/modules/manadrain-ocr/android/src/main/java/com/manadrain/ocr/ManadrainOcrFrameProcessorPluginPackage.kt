package com.manadrain.ocr

import com.facebook.react.ReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.uimanager.ViewManager
import com.mrousavy.camera.frameprocessors.FrameProcessorPluginRegistry
import java.util.concurrent.atomic.AtomicBoolean

/**
 * ReactPackage that registers ManaDrain's `"scanCardRois"` VisionCamera v4
 * Frame Processor Plugin once at application startup.
 */
class ManadrainOcrFrameProcessorPluginPackage : ReactPackage {

  companion object {
    const val PLUGIN_NAME = "scanCardRois"
    private val registered = AtomicBoolean(false)

    fun ensureRegistered() {
      if (registered.compareAndSet(false, true)) {
        FrameProcessorPluginRegistry.addFrameProcessorPlugin(PLUGIN_NAME) { proxy, options ->
          ManadrainOcrFrameProcessorPlugin(proxy, options)
        }
      }
    }

    init {
      ensureRegistered()
    }
  }

  override fun createNativeModules(reactContext: ReactApplicationContext): List<NativeModule> {
    ensureRegistered()
    return listOf(
      ManadrainCatalogIoModule(reactContext),
      ManadrainDiagnosticsModule(reactContext),
      ManadrainSoundPoolModule(reactContext),
    )
  }

  override fun createViewManagers(
    reactContext: ReactApplicationContext
  ): List<ViewManager<*, *>> {
    return emptyList()
  }
}
