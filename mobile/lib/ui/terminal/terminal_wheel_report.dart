import 'dart:convert';
import 'dart:typed_data';

import 'package:xterm/xterm.dart';

/// xterm.dart 4.0.0 adds Shift to both wheel button codes (68/69).
/// A one-finger gesture sends unmodified wheel buttons, as in XTerm ctlseqs.
Uint8List encodeTerminalWheel({
  required bool up,
  required CellOffset cell,
  required MouseReportMode mode,
}) {
  const wheelUp = 64;
  const wheelDown = 65;
  const x10Offset = 32;
  const x10Max = 255 - x10Offset;
  const utf8Max = 2047 - x10Offset;
  final button = up ? wheelUp : wheelDown;
  final col = cell.x + 1;
  final row = cell.y + 1;

  return switch (mode) {
    MouseReportMode.sgr => utf8.encode('\x1b[<$button;$col;${row}M'),
    MouseReportMode.urxvt => utf8.encode(
      '\x1b[${button + x10Offset};$col;${row}M',
    ),
    MouseReportMode.normal => Uint8List.fromList([
      27,
      91,
      77,
      button + x10Offset,
      col.clamp(1, x10Max) + x10Offset,
      row.clamp(1, x10Max) + x10Offset,
    ]),
    MouseReportMode.utf => utf8.encode(
      String.fromCharCodes([
        27,
        91,
        77,
        button + x10Offset,
        col.clamp(1, utf8Max) + x10Offset,
        row.clamp(1, utf8Max) + x10Offset,
      ]),
    ),
  };
}
