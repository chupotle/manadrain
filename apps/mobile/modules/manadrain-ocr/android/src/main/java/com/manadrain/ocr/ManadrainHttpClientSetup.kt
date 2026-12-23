package com.manadrain.ocr

import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import com.facebook.react.modules.network.OkHttpClientFactory
import com.facebook.react.modules.network.OkHttpClientProvider

/**
 * Configures React Native Android's shared OkHttpClient (used by Fresco `<Image>`
 * and `fetch`) to replace OkHttp's generic default `okhttp/...` User-Agent with an
 * identifying `ManaDrain/<version> (Android)` header.
 *
 * Scryfall Edge CDN (`cards.scryfall.io`) rejects generic library User-Agents with
 * HTTP 400 (`generic_user_agent`). Explicit per-request `User-Agent` headers sent
 * from JS are preserved untouched.
 */
object ManadrainHttpClientSetup {
  @Volatile
  private var installed = false

  fun installDefaultUserAgent(context: Context) {
    if (installed) {
      return
    }
    synchronized(this) {
      if (installed) {
        return
      }
      installed = true
      val appContext = context.applicationContext
      val versionName = resolveVersionName(appContext)
      val defaultUa = "ManaDrain/$versionName (Android)"

      OkHttpClientProvider.setOkHttpClientFactory(
        OkHttpClientFactory {
          // Always derive from OkHttpClientProvider.createClientBuilder(appContext)
          // so ReactCookieJarContainer stays attached for FrescoModule.
          OkHttpClientProvider.createClientBuilder(appContext)
            .addNetworkInterceptor { chain ->
              val request = chain.request()
              val existingUa = request.header("User-Agent")
              if (existingUa.isNullOrBlank() || existingUa.startsWith("okhttp/", ignoreCase = true)) {
                val updated = request.newBuilder()
                  .header("User-Agent", defaultUa)
                  .build()
                chain.proceed(updated)
              } else {
                chain.proceed(request)
              }
            }
            .build()
        },
      )
    }
  }

  private fun resolveVersionName(context: Context): String {
    return try {
      val pm = context.packageManager
      val pkgInfo = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        pm.getPackageInfo(context.packageName, PackageManager.PackageInfoFlags.of(0))
      } else {
        @Suppress("DEPRECATION")
        pm.getPackageInfo(context.packageName, 0)
      }
      pkgInfo.versionName?.takeIf { it.isNotBlank() } ?: "0.5.1"
    } catch (_: Throwable) {
      "0.5.1"
    }
  }
}
