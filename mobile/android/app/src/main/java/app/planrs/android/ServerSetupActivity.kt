package app.planrs.android

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.foundation.isSystemInDarkTheme
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.util.concurrent.TimeUnit

class ServerSetupActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        val initialUrl = intent.getStringExtra(EXTRA_INITIAL_ORIGIN)
            ?: ApkConfigReader.readPreconfiguredOrigin(this)
            ?: ""

        setContent {
            val colors = if (isSystemInDarkTheme()) darkColorScheme() else lightColorScheme()
            MaterialTheme(colorScheme = colors) {
                ServerSetupScreen(
                    initialUrl = initialUrl,
                    onConnected = { origin ->
                        ServerOriginStore.saveOrigin(this, origin)
                        val launch = Intent(this, MainActivity::class.java).apply {
                            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK
                        }
                        startActivity(launch)
                        finish()
                    }
                )
            }
        }
    }

    companion object {
        const val EXTRA_INITIAL_ORIGIN = "initial_origin"

        private val httpClient = OkHttpClient.Builder()
            .connectTimeout(8, TimeUnit.SECONDS)
            .readTimeout(8, TimeUnit.SECONDS)
            .followRedirects(false)
            .build()

        internal suspend fun probeServer(origin: String): Result<Unit> = withContext(Dispatchers.IO) {
            try {
                val request = Request.Builder()
                    .url("$origin/api/auth/methods")
                    .header("Accept", "application/json")
                    .get()
                    .build()
                httpClient.newCall(request).execute().use { response ->
                    if (!response.isSuccessful) {
                        return@withContext Result.failure(
                            IllegalStateException("Server responded with HTTP ${response.code}.")
                        )
                    }
                    val body = response.body?.string().orEmpty()
                    val json = JSONObject(body)
                    if (!json.has("password")) {
                        return@withContext Result.failure(
                            IllegalStateException("This URL does not look like a planrs server.")
                        )
                    }
                    Result.success(Unit)
                }
            } catch (error: Exception) {
                Result.failure(
                    IllegalStateException(
                        error.message?.takeIf { it.isNotBlank() }
                            ?: "Could not connect to $origin over HTTPS."
                    )
                )
            }
        }
    }
}

@Composable
private fun ServerSetupScreen(
    initialUrl: String,
    onConnected: (String) -> Unit
) {
    val scope = rememberCoroutineScope()
    var input by remember { mutableStateOf(initialUrl) }
    var busy by remember { mutableStateOf(false) }
    var errorMessage by remember { mutableStateOf<String?>(null) }

    fun submit() {
        if (busy) return
        val normalized = ServerOriginStore.normalizeHttpsOrigin(input)
        if (normalized == null) {
            errorMessage = "Enter a valid HTTPS server address (for example, https://notes.example.com)."
            return
        }
        errorMessage = null
        busy = true
        scope.launch {
            val result = ServerSetupActivity.probeServer(normalized)
            busy = false
            result.fold(
                onSuccess = { onConnected(normalized) },
                onFailure = { error ->
                    errorMessage = error.message ?: "Could not reach server."
                }
            )
        }
    }

    Scaffold { padding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(padding)
                .padding(horizontal = 24.dp, vertical = 32.dp)
                .imePadding(),
            verticalArrangement = Arrangement.Center
        ) {
            Text(
                text = "planrs",
                style = MaterialTheme.typography.headlineMedium
            )
            Spacer(modifier = Modifier.height(8.dp))
            Text(
                text = "Enter your self-hosted planrs server URL to connect over HTTPS.",
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
            Spacer(modifier = Modifier.height(24.dp))
            OutlinedTextField(
                value = input,
                onValueChange = {
                    input = it
                    errorMessage = null
                },
                label = { Text("Server URL") },
                placeholder = { Text("https://notes.example.com") },
                singleLine = true,
                enabled = !busy,
                isError = errorMessage != null,
                keyboardOptions = KeyboardOptions(
                    keyboardType = KeyboardType.Uri,
                    imeAction = ImeAction.Go
                ),
                keyboardActions = KeyboardActions(onGo = { submit() }),
                modifier = Modifier.fillMaxWidth()
            )
            if (errorMessage != null) {
                Spacer(modifier = Modifier.height(8.dp))
                Text(
                    text = errorMessage.orEmpty(),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.error
                )
            }
            Spacer(modifier = Modifier.height(20.dp))
            Button(
                onClick = { submit() },
                enabled = !busy && input.isNotBlank(),
                modifier = Modifier.fillMaxWidth()
            ) {
                if (busy) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(18.dp),
                        strokeWidth = 2.dp
                    )
                } else {
                    Text("Connect")
                }
            }
        }
    }
}
