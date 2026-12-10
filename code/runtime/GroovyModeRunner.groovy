import groovy.json.JsonOutput
import groovy.json.JsonSlurper
import groovy.lang.GroovyInterceptable

import java.net.ProxySelector
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.time.Duration

/** Ends a script successfully through the exit() binding. */
class GroovyModeExitSignal extends RuntimeException {
	GroovyModeExitSignal() {
		super("Script exited", null, false, false)
	}
}

/** Reports a failed nested tool call to the script. */
class GroovyModeToolException extends RuntimeException {
	GroovyModeToolException(String message) {
		super(message)
	}
}

/** Signals output limits that remain fatal even when script code catches them. */
class GroovyModeOutputLimit extends RuntimeException {
	GroovyModeOutputLimit(String message) {
		super(message)
	}
}

/** Measures rendered output in UTF-8 bytes rather than UTF-16 code units. */
class GroovyModeBytes {
	static long utf8Length(CharSequence value) {
		if (value == null) return 0L
		return value.toString().getBytes(StandardCharsets.UTF_8).length as long
	}
}

/** Writes each output item immediately so failed JVMs retain partial output. */
class GroovyModeEventSink {
	static final long MAX_OUTPUT_BYTES = 16L * 1024L * 1024L
	static final int MAX_OUTPUT_ITEMS = 100_000

	private final Writer writer
	private long bytes = 0
	private int items = 0
	private boolean closed = false
	volatile boolean limitExceeded = false
	volatile String limitMessage

	GroovyModeEventSink(File file) {
		writer = Files.newBufferedWriter(file.toPath(), StandardCharsets.UTF_8)
	}

	synchronized void emit(Map event) {
		String serialized = JsonOutput.toJson(event)
		items++
		charge(GroovyModeBytes.utf8Length(serialized) + 1L)
		writer.write(serialized)
		writer.write("\n")
		writer.flush()
	}

	/** Charge output bytes against the 16 MiB ceiling without writing an event. */
	synchronized void charge(long size) {
		requireOpen()
		bytes += size
		enforceLimit()
	}

	/** Reject buffered output that would breach the ceiling before it is written. */
	synchronized void requireCapacity(long size) {
		requireOpen()
		if (bytes + size > MAX_OUTPUT_BYTES || items > MAX_OUTPUT_ITEMS) {
			exceedLimit()
		}
	}

	private void requireOpen() {
		if (closed) throw new IllegalStateException("Script output was written after the output stream closed.")
	}

	private void enforceLimit() {
		if (bytes > MAX_OUTPUT_BYTES || items > MAX_OUTPUT_ITEMS) exceedLimit()
	}

	private void exceedLimit() {
		limitExceeded = true
		limitMessage = "Script output exceeded 16 MiB or 100,000 items."
		throw new GroovyModeOutputLimit(limitMessage)
	}

	void text(String value) {
		emit([type: "text", text: value])
	}

	void console(String value) {
		emit([type: "console", text: value])
	}

	void image(String data, String mimeType) {
		emit([type: "image", data: data, mimeType: mimeType])
	}

	synchronized void close() {
		if (closed) return
		closed = true
		writer.close()
	}
}

/** Turns a PrintWriter's line-oriented writes into console output events. */
class GroovyModeConsoleWriter extends Writer {
	private final GroovyModeEventSink sink
	private final StringBuilder buffer = new StringBuilder()

	GroovyModeConsoleWriter(GroovyModeEventSink sink) {
		this.sink = sink
	}

	@Override
	synchronized void write(char[] chars, int offset, int length) {
		buffer.append(new String(chars, offset, length))
		int newline
		while ((newline = buffer.indexOf("\n")) >= 0) {
			String line = buffer.substring(0, newline)
			if (line.endsWith("\r")) line = line.substring(0, line.length() - 1)
			buffer.delete(0, newline + 1)
			sink.console(line)
		}
		if (buffer.length() > 0) sink.requireCapacity(GroovyModeBytes.utf8Length(buffer))
	}

	@Override
	synchronized void flush() {
		if (buffer.length() == 0) return
		String pending = buffer.toString()
		buffer.setLength(0)
		sink.console(pending)
	}

	@Override
	void close() {
		flush()
	}
}

/** Implements console.log/info/warn/error/debug. */
class GroovyModeConsole {
	private final GroovyModeEventSink sink

	GroovyModeConsole(GroovyModeEventSink sink) {
		this.sink = sink
	}

	Object methodMissing(String name, Object arguments) {
		if (!(name in ["log", "info", "warn", "error", "debug"])) {
			throw new MissingMethodException(name, GroovyModeConsole, arguments as Object[])
		}
		Object[] values = arguments as Object[]
		sink.console(values.collect { String.valueOf(it) }.join(" "))
		return null
	}
}

/** Exposes invocation-scoped workspace information without inferring a root in Construct code. */
class GroovyModeWorkspace {
	private final java.nio.file.Path workspaceRoot

	GroovyModeWorkspace(String root) {
		if (root == null || root.isBlank()) throw new IllegalArgumentException("The workspace root is missing.")
		this.workspaceRoot = java.nio.file.Path.of(root).toAbsolutePath().normalize()
	}

	String root() {
		return workspaceRoot.toString()
	}
}

/** Resolves tool declarations without exposing helper methods to script-facing dispatch. */
class GroovyModeToolRegistry {
	private final List<Map> declarations

	GroovyModeToolRegistry(Map configuration) {
		this.declarations = (configuration.tools as List).collect { it as Map }
	}

	List<Map> allDeclarations() {
		return declarations
	}

	static String normalizeIdentifier(String value) {
		if (value == null) return ""
		String normalized = value.replaceAll('[^A-Za-z0-9_$]', '_')
		return normalized.matches('^[A-Za-z_$].*') ? normalized : "_${normalized}"
	}

	Map declaration(String name) {
		List<Map> exact = declarations.findAll { it.name == name }
		if (exact.size() == 1) return exact[0]
		if (exact.size() > 1) {
			throw new GroovyModeToolException("Tool name ${JsonOutput.toJson(name)} is ambiguous. Use tools.call(rawName, args).")
		}
		List<Map> normalized = declarations.findAll { it.scriptName == name }
		if (normalized.isEmpty()) {
			throw new GroovyModeToolException("Tool ${JsonOutput.toJson(name)} is not callable. Inspect ALL_TOOLS or describeTool(name).")
		}
		if (normalized.size() > 1) {
			throw new GroovyModeToolException("Tool name ${JsonOutput.toJson(name)} is ambiguous. Use tools.call(rawName, args).")
		}
		return normalized[0]
	}

	String describe(String name) {
		try {
			return declaration(name).description as String
		} catch (GroovyModeToolException ignored) {
			return null
		}
	}

	Map namespace(String name) {
		Map found
		List<String> names = []
		String wanted = normalizeIdentifier(name)
		for (Map declaration : declarations) {
			Map namespace = declaration.namespace as Map
			if (namespace == null) continue
			List<String> aliases = (namespace.aliases ?: []) as List<String>
			if (!matchesNamespace(namespace, aliases, name, wanted)) continue
			if (found == null) found = namespace
			names.add(declaration.scriptName as String)
		}
		if (found == null) return null
		Map result = [name: found.name, tools: names]
		if (found.description != null) result.description = found.description
		if (found.instructions != null) result.instructions = found.instructions
		return result
	}

	private static boolean matchesNamespace(Map namespace, List<String> aliases, String name, String wanted) {
		if (namespace.name == name) return true
		if (name in aliases) return true
		if (normalizeIdentifier(namespace.name as String) == wanted) return true
		return aliases.any { normalizeIdentifier(it as String) == wanted }
	}
}

/** Performs the authenticated loopback call for one resolved tool. */
class GroovyModeToolClient {
	private final GroovyModeToolRegistry registry
	private final HttpClient client
	private final URI endpoint
	private final String token

	GroovyModeToolClient(Map configuration, GroovyModeToolRegistry registry) {
		this.registry = registry
		this.client = HttpClient.newBuilder()
			.connectTimeout(Duration.ofSeconds(5))
			.proxy(ProxySelector.of(null))
			.version(HttpClient.Version.HTTP_1_1)
			.build()
		this.endpoint = URI.create("http://127.0.0.1:${configuration.port}/v1/tool")
		this.token = configuration.token as String
	}

	Object invoke(String requestedName, Map arguments) {
		String actualName = registry.declaration(requestedName).name as String
		String requestId = UUID.randomUUID().toString()
		String payload = JsonOutput.toJson([requestId: requestId, name: actualName, args: arguments])
		HttpRequest request = HttpRequest.newBuilder(endpoint)
			.header("Authorization", "Bearer ${token}")
			.header("Content-Type", "application/json; charset=utf-8")
			.POST(HttpRequest.BodyPublishers.ofString(payload, StandardCharsets.UTF_8))
			.build()
		HttpResponse<String> response
		try {
			response = client.send(request, HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8))
		} catch (InterruptedException error) {
			Thread.currentThread().interrupt()
			throw new GroovyModeToolException("Tool ${actualName} was interrupted: ${error.message}")
		} catch (IOException error) {
			throw new GroovyModeToolException("Tool ${actualName} could not reach pi: ${error.message}")
		}
		Map parsed
		try {
			parsed = new JsonSlurper().parseText(response.body()) as Map
		} catch (Exception error) {
			throw new GroovyModeToolException("Tool ${actualName} returned an invalid bridge response (HTTP ${response.statusCode()}).")
		}
		if (response.statusCode() != 200 || parsed.ok != true) {
			String message = parsed.error instanceof Map ? parsed.error.message : "HTTP ${response.statusCode()}"
			throw new GroovyModeToolException("Tool ${actualName} failed: ${message}")
		}
		return parsed.value
	}
}

/**
 * Intercepts every script-facing call so tool names never reach DefaultGroovyMethods.
 * The body must never call a method on this instance. Such a call is intercepted again.
 */
class GroovyModeTools implements GroovyInterceptable {
	private final GroovyModeToolClient client

	GroovyModeTools(Map configuration, GroovyModeToolRegistry registry) {
		this.client = new GroovyModeToolClient(configuration, registry)
	}

	@Override
	Object invokeMethod(String name, Object arguments) {
		Object[] values = arguments as Object[]
		if (name == "call") {
			if (values.length == 1 && values[0] instanceof CharSequence) return client.invoke(values[0].toString(), [:])
			if (values.length == 2 && values[0] instanceof CharSequence && values[1] instanceof Map) {
				return client.invoke(values[0].toString(), values[1] as Map)
			}
			throw new GroovyModeToolException("tools.call expects a tool name and an optional argument map, for example tools.call('read', [path: 'file.txt']).")
		}
		if (values.length == 0) return client.invoke(name, [:])
		if (values.length == 1 && values[0] instanceof Map) return client.invoke(name, values[0] as Map)
		throw new GroovyModeToolException("Tool ${name} expects one argument map, for example tools.${name}(path: 'file.txt').")
	}
}

/** Parse the image forms accepted by the output API. */
class GroovyModeImages {
	static final List<String> SUPPORTED_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"]
	static final String DATA_URL_PREFIX = "data:"
	static final String BASE64_MARKER = ";base64,"

	static List<String> parse(Object value) {
		String data
		String mimeType
		if (value instanceof CharSequence) {
			return parseDataUrl(value.toString())
		}
		if (value instanceof Map) {
			Map map = value as Map
			if (map.type == "image" && map.data instanceof CharSequence && map.mimeType instanceof CharSequence) {
				data = map.data.toString()
				mimeType = map.mimeType.toString()
			} else if (map.image_url != null) {
				Object reference = map.image_url
				if (reference instanceof Map) reference = reference.url
				if (reference instanceof CharSequence) return parseDataUrl(reference.toString())
			}
		}
		if (data == null || mimeType == null) {
			throw new IllegalArgumentException("image() expects a base64 data URL, { image_url }, or { type: 'image', data, mimeType }.")
		}
		if (!(mimeType in SUPPORTED_TYPES)) {
			throw new IllegalArgumentException("image() supports PNG, JPEG, GIF, and WebP.")
		}
		decode(data)
		return [data, mimeType]
	}

	private static List<String> parseDataUrl(String value) {
		if (!value.startsWith(DATA_URL_PREFIX)) throw new IllegalArgumentException(dataUrlMessage())
		int marker = value.indexOf(BASE64_MARKER, DATA_URL_PREFIX.length())
		if (marker < 0) throw new IllegalArgumentException(dataUrlMessage())
		String mimeType = value.substring(DATA_URL_PREFIX.length(), marker)
		if (!(mimeType in SUPPORTED_TYPES)) throw new IllegalArgumentException(dataUrlMessage())
		String data = value.substring(marker + BASE64_MARKER.length())
		decode(data)
		return [data, mimeType]
	}

	private static String dataUrlMessage() {
		return "image() only accepts base64 PNG, JPEG, GIF, or WebP data URLs."
	}

	private static void decode(String data) {
		byte[] decoded = Base64.decoder.decode(data)
		if (decoded.length == 0) throw new IllegalArgumentException("image() received an empty image payload.")
	}
}

if (args.length != 2) {
	throw new IllegalArgumentException("Usage: GroovyModeRunner.groovy <configuration.json> <script.groovy>")
}

File configurationFile = new File(args[0])
File scriptFile = new File(args[1])
Map configuration = new JsonSlurper().parse(configurationFile, "UTF-8") as Map
GroovyModeEventSink sink = new GroovyModeEventSink(new File(configuration.eventLogPath as String))
GroovyModeToolRegistry registry = new GroovyModeToolRegistry(configuration)
GroovyModeTools tools = new GroovyModeTools(configuration, registry)
PrintWriter consoleWriter = new PrintWriter(new GroovyModeConsoleWriter(sink), true)
Map result = [ok: false, hasReturnValue: false]

Closure<String> renderValue = { Object value ->
	if (value == null) return "null"
	if (value instanceof CharSequence) return value.toString()
	try {
		return JsonOutput.toJson(value)
	} catch (Throwable ignored) {
		// Fall through to a plain string rendering.
	}
	try {
		return String.valueOf(value)
	} catch (Throwable ignored) {
		String type = "unknown"
		try {
			type = value.getClass().name
		} catch (Throwable ignoredType) {
			// Keep the unknown placeholder.
		}
		return "<unrenderable ${type}>"
	}
}

Binding binding = new Binding()
binding.setVariable("workspace", new GroovyModeWorkspace(configuration.workspaceRoot as String))
binding.setVariable("tools", tools)
binding.setVariable("console", new GroovyModeConsole(sink))
binding.setVariable("out", consoleWriter)
binding.setVariable("ALL_TOOLS", Collections.unmodifiableList(registry.allDeclarations().collect {
	Collections.unmodifiableMap([name: it.scriptName, description: it.description])
}))
binding.setVariable("text", { Object value = null ->
	sink.text(renderValue.call(value))
})
binding.setVariable("image", { Object value ->
	List<String> parsed = GroovyModeImages.parse(value)
	sink.image(parsed[0], parsed[1])
})
binding.setVariable("exit", { -> throw new GroovyModeExitSignal() })
binding.setVariable("describeTool", { String name -> registry.describe(name) })
binding.setVariable("describeNamespace", { String name -> registry.namespace(name) })

try {
	GroovyShell shell = new GroovyShell(this.class.classLoader, binding)
	Script script = shell.parse(scriptFile.getText("UTF-8"), "script.groovy")
	Object value = script.run()
	result.ok = true
	result.hasReturnValue = value != null
	if (value != null) {
		String rendered = renderValue.call(value)
		sink.charge(GroovyModeBytes.utf8Length(rendered))
		result.value = rendered
	}
} catch (GroovyModeExitSignal ignored) {
	result.ok = true
} catch (Throwable error) {
	result.ok = false
	StringWriter stack = new StringWriter()
	error.printStackTrace(new PrintWriter(stack))
	result.error = [kind: "script", name: error.class.simpleName, message: error.message ?: error.class.name, stack: stack.toString()]
} finally {
	try {
		consoleWriter.flush()
	} catch (Throwable error) {
		if (result.ok) {
			result.ok = false
			result.error = [kind: "script", name: error.class.simpleName, message: error.message ?: error.class.name]
		}
	}
	try {
		sink.close()
	} catch (Throwable error) {
		if (result.ok) {
			result.ok = false
			result.error = [kind: "script", name: error.class.simpleName, message: error.message ?: error.class.name]
		}
	}
	if (sink.limitExceeded && result.ok) {
		result.ok = false
		result.hasReturnValue = false
		result.error = [kind: "script", name: "GroovyModeOutputLimit", message: sink.limitMessage]
	}
	if (!result.ok) result.hasReturnValue = false
	int exitCode = 0
	try {
		Files.writeString(new File(configuration.resultPath as String).toPath(), JsonOutput.toJson(result), StandardCharsets.UTF_8)
	} catch (Throwable error) {
		System.err.println("Could not write GroovyMode result: ${error.message}")
		exitCode = 1
	}
	System.out.flush()
	System.err.flush()
	System.exit(exitCode)
}
