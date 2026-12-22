import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:mobile/ui/terminal/terminal_wheel_report.dart';
import 'package:xterm/xterm.dart';

void main() {
  test('SGR: unmodified up/down, one-based coordinates', () {
    expect(
      utf8.decode(
        encodeTerminalWheel(
          up: true,
          cell: const CellOffset(0, 3),
          mode: MouseReportMode.sgr,
        ),
      ),
      '\x1b[<64;1;4M',
    );
    expect(
      utf8.decode(
        encodeTerminalWheel(
          up: false,
          cell: const CellOffset(7, 0),
          mode: MouseReportMode.sgr,
        ),
      ),
      '\x1b[<65;8;1M',
    );
  });

  test('legacy coordinates are raw single bytes, bounded to 255', () {
    expect(
      encodeTerminalWheel(
        up: false,
        cell: const CellOffset(160, 400),
        mode: MouseReportMode.normal,
      ),
      [27, 91, 77, 97, 193, 255],
    );
  });

  test('1005 extends coordinates with UTF-8', () {
    expect(
      encodeTerminalWheel(
        up: true,
        cell: const CellOffset(159, 0),
        mode: MouseReportMode.utf,
      ),
      [27, 91, 77, 96, 195, 128, 33],
    );
  });

  test('1015 encodes the button as decimal code plus 32', () {
    expect(
      utf8.decode(
        encodeTerminalWheel(
          up: true,
          cell: const CellOffset(7, 9),
          mode: MouseReportMode.urxvt,
        ),
      ),
      '\x1b[96;8;10M',
    );
  });
}
