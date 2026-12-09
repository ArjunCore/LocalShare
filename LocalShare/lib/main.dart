import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'package:file_picker/file_picker.dart';
import 'package:flutter/material.dart';
import 'package:path_provider/path_provider.dart';

const discoveryPort = 53318, httpPort = 53317;

void main() => runApp(MaterialApp(
      title: 'LocalShare',
      theme: ThemeData(useMaterial3: true, colorSchemeSeed: Colors.indigo),
      darkTheme: ThemeData(useMaterial3: true, colorSchemeSeed: Colors.indigo, brightness: Brightness.dark),
      home: const Home(),
    ));

class Device {
  final String id, name, ip;
  DateTime seen;
  Device(this.id, this.name, this.ip, this.seen);
}

class Home extends StatefulWidget {
  const Home({super.key});
  @override
  State<Home> createState() => _HomeState();
}

class _HomeState extends State<Home> {
  final id = DateTime.now().microsecondsSinceEpoch.toString();
  final name = Platform.localHostname;
  final devices = <String, Device>{};
  final log = <String>[];
  String status = '', savePath = '';
  late Directory saveDir;
  RawDatagramSocket? udp;
  Timer? timer;

  @override
  void initState() {
    super.initState();
    init();
  }

  @override
  void dispose() {
    timer?.cancel();
    udp?.close();
    super.dispose();
  }

  Future<Directory> pickDir() async {
    final cands = <String>[];
    if (Platform.isAndroid) cands.add('/storage/emulated/0/Download/LocalShare');
    if (Platform.isWindows) cands.add('${Platform.environment['USERPROFILE']}\\Downloads\\LocalShare');
    for (final p in cands) {
      try {
        final d = Directory(p)..createSync(recursive: true);
        final t = File('${d.path}/.t')..writeAsStringSync('1');
        t.deleteSync();
        return d;
      } catch (_) {}
    }
    final base = (Platform.isAndroid ? await getExternalStorageDirectory() : null) ?? await getApplicationDocumentsDirectory();
    return Directory('${base.path}/LocalShare')..createSync(recursive: true);
  }

  Future<void> init() async {
    saveDir = await pickDir();
    setState(() => savePath = saveDir.path);
    try {
      final s = await HttpServer.bind(InternetAddress.anyIPv4, httpPort, shared: true);
      s.listen(handle);
    } catch (e) {
      setState(() => status = 'Server error: $e');
    }
    try {
      udp = await RawDatagramSocket.bind(InternetAddress.anyIPv4, discoveryPort, reuseAddress: true);
      udp!.broadcastEnabled = true;
      udp!.listen((e) {
        if (e != RawSocketEvent.read) return;
        final d = udp!.receive();
        if (d == null) return;
        try {
          final m = jsonDecode(utf8.decode(d.data));
          if (m['id'] == id) return;
          devices[m['id']] = Device(m['id'], m['name'], d.address.address, DateTime.now());
          if (mounted) setState(() {});
        } catch (_) {}
      });
    } catch (e) {
      setState(() => status = 'Discovery error: $e (use the link button to enter an IP)');
    }
    timer = Timer.periodic(const Duration(seconds: 2), (_) => tick());
    tick();
  }

  Future<void> tick() async {
    final data = utf8.encode(jsonEncode({'id': id, 'name': name}));
    final targets = <String>{'255.255.255.255'};
    try {
      for (final i in await NetworkInterface.list(type: InternetAddressType.IPv4)) {
        for (final a in i.addresses) {
          final p = a.address.split('.');
          if (p.length == 4) targets.add('${p[0]}.${p[1]}.${p[2]}.255');
        }
      }
    } catch (_) {}
    for (final t in targets) {
      try {
        udp?.send(data, InternetAddress(t), discoveryPort);
      } catch (_) {}
    }
    final before = devices.length;
    devices.removeWhere((_, d) => DateTime.now().difference(d.seen).inSeconds > 8);
    if (mounted && before != devices.length) setState(() {});
  }

  File uniq(String n) {
    var f = File('${saveDir.path}/$n');
    final dot = n.lastIndexOf('.');
    final base = dot > 0 ? n.substring(0, dot) : n, ext = dot > 0 ? n.substring(dot) : '';
    for (var i = 1; f.existsSync(); i++) {
      f = File('${saveDir.path}/$base ($i)$ext');
    }
    return f;
  }

  Future<void> handle(HttpRequest req) async {
    if (req.method == 'POST' && req.uri.path == '/upload') {
      try {
        final n = Uri.decodeComponent(req.headers.value('x-filename') ?? 'file')
            .split(RegExp(r'[\\/]'))
            .last
            .replaceAll(RegExp(r'[:*?"<>|]'), '_');
        final f = uniq(n.isEmpty ? 'file' : n);
        final sink = f.openWrite();
        await sink.addStream(req);
        await sink.close();
        if (mounted) setState(() => log.insert(0, '✓ Received ${f.uri.pathSegments.last}'));
        req.response.statusCode = 200;
      } catch (e) {
        req.response.statusCode = 500;
      }
    } else {
      req.response.statusCode = 404;
    }
    await req.response.close();
  }

  Future<void> sendTo(String ip) async {
    final r = await FilePicker.platform.pickFiles(allowMultiple: true);
    if (r == null) return;
    final client = HttpClient();
    for (final pf in r.files) {
      if (pf.path == null) continue;
      final file = File(pf.path!);
      final size = await file.length();
      var sent = 0;
      final sw = Stopwatch()..start();
      try {
        final req = await client.postUrl(Uri.http('$ip:$httpPort', '/upload'));
        req.headers.set('x-filename', Uri.encodeComponent(pf.name));
        req.contentLength = size;
        await req.addStream(file.openRead().map((c) {
          sent += c.length;
          if (sw.elapsedMilliseconds > 150 && mounted) {
            sw.reset();
            setState(() => status = 'Sending ${pf.name}: ${size == 0 ? 100 : (sent * 100 ~/ size)}%');
          }
          return c;
        }));
        final res = await req.close();
        await res.drain();
        log.insert(0, res.statusCode == 200 ? '↑ Sent ${pf.name}' : '✗ Failed ${pf.name}');
      } catch (e) {
        log.insert(0, '✗ Failed ${pf.name}: $e');
      }
    }
    client.close();
    if (mounted) setState(() => status = '');
  }

  Future<void> manual() async {
    final c = TextEditingController();
    final ip = await showDialog<String>(
      context: context,
      builder: (_) => AlertDialog(
        title: const Text('Send to IP address'),
        content: TextField(controller: c, autofocus: true, decoration: const InputDecoration(hintText: 'e.g. 192.168.1.5'), onSubmitted: (v) => Navigator.pop(context, v)),
        actions: [TextButton(onPressed: () => Navigator.pop(context, c.text), child: const Text('Choose files'))],
      ),
    );
    if (ip != null && ip.trim().isNotEmpty) sendTo(ip.trim());
  }

  @override
  Widget build(BuildContext context) {
    final list = devices.values.toList();
    return Scaffold(
      appBar: AppBar(
        title: Text('LocalShare · $name'),
        actions: [IconButton(icon: const Icon(Icons.add_link), tooltip: 'Send to IP address', onPressed: manual)],
      ),
      body: Column(children: [
        Expanded(
          flex: 3,
          child: list.isEmpty
              ? const Center(
                  child: Padding(
                      padding: EdgeInsets.all(24),
                      child: Text('Looking for devices…\nOpen LocalShare on the other device and connect both to the same WiFi or hotspot.', textAlign: TextAlign.center)))
              : ListView(children: [
                  for (final d in list)
                    Card(child: ListTile(leading: const Icon(Icons.devices), title: Text(d.name), subtitle: Text(d.ip), trailing: const Icon(Icons.send), onTap: () => sendTo(d.ip)))
                ]),
        ),
        if (status.isNotEmpty) Padding(padding: const EdgeInsets.all(8), child: Text(status)),
        const Divider(),
        Padding(padding: const EdgeInsets.all(8), child: Text('Received files are saved in: $savePath', style: const TextStyle(fontSize: 12))),
        Expanded(flex: 2, child: ListView(children: [for (final l in log) ListTile(dense: true, title: Text(l))])),
      ]),
    );
  }
}
