import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:pscreen_home/features/home/presentation/components/span_reorderable_grid.dart';

Widget _buildGrid({required ValueChanged<List<int>> onReorder}) {
  return MaterialApp(
    home: Scaffold(
      body: SpanReorderableGrid<int>(
        items: const <int>[0, 1, 2, 3],
        spanOf: (int i) => const CardGridSpan(),
        keyOf: (int i) => 'k$i',
        itemBuilder: (BuildContext context, int index, int item) =>
            Container(key: ValueKey<int>(item), color: Colors.teal),
        onReorder: onReorder,
        crossAxisCount: 4,
      ),
    ),
  );
}

void main() {
  testWidgets('长按空白处 500ms 进入编辑态并显示完成按钮，点完成退出', (WidgetTester tester) async {
    await tester.pumpWidget(_buildGrid(onReorder: (_) {}));

    expect(find.text('完成'), findsNothing);

    // 第一格占据 y=16..204，x≈50 是卡片；下方 y=300 是空白区。
    final TestGesture gesture = await tester.startGesture(const Offset(400, 300));
    await tester.pump(const Duration(milliseconds: 600));
    await gesture.up();
    // 编辑态有 _Jiggle 无限循环动画，不能用 pumpAndSettle（永不 settle）。
    await tester.pump();

    expect(find.text('完成'), findsOneWidget, reason: '长按空白处应进入编辑态');

    await tester.tap(find.text('完成'));
    await tester.pump();
    expect(find.text('完成'), findsNothing, reason: '完成后应退出编辑态');
  });

  testWidgets('卡片上长按不进入编辑态，不影响卡片本身的操作', (WidgetTester tester) async {
    await tester.pumpWidget(_buildGrid(onReorder: (_) {}));

    final TestGesture gesture = await tester.startGesture(const Offset(50, 50));
    await tester.pump(const Duration(milliseconds: 800));
    await gesture.up();
    await tester.pump();

    expect(find.text('完成'), findsNothing, reason: '卡片长按时不能被排序抢占');
  });

  testWidgets('在卡片上拖动（滚动手势）不进入编辑态', (WidgetTester tester) async {
    await tester.pumpWidget(_buildGrid(onReorder: (_) {}));

    final TestGesture gesture = await tester.startGesture(const Offset(120, 150));
    await gesture.moveTo(const Offset(120, 100));
    await tester.pump(const Duration(milliseconds: 120));
    await gesture.moveTo(const Offset(120, 40));
    await tester.pump(const Duration(milliseconds: 120));
    await gesture.up();
    await tester.pump();

    expect(find.text('完成'), findsNothing, reason: '从卡片上开始的滚动不应触发排序');
  });

  testWidgets('短按空白处（<500ms）不进入编辑态', (WidgetTester tester) async {
    await tester.pumpWidget(_buildGrid(onReorder: (_) {}));

    final TestGesture gesture = await tester.startGesture(const Offset(400, 300));
    await tester.pump(const Duration(milliseconds: 120));
    await gesture.up();
    await tester.pumpAndSettle();

    expect(find.text('完成'), findsNothing, reason: '短按不应进入编辑态');
  });

  group('reorderByInsert（插入式排序，非交换）', () {
    test('向后拖动：取出源项插入到目标位置，中间项顺移', () {
      // 把 0 号拖到 2 号：期望 [1,2,0,3]，而非交换得到的 [2,1,0,3]。
      expect(reorderByInsert([0, 1, 2, 3], 0, 2), [1, 2, 0, 3]);
    });

    test('向前拖动：取出源项插入到目标位置，中间项顺移', () {
      // 把 3 号拖到 1 号：期望 [0,3,1,2]，而非交换得到的 [0,3,2,1]。
      expect(reorderByInsert([0, 1, 2, 3], 3, 1), [0, 3, 1, 2]);
    });

    test('相邻拖动等价于交换，且源/目标相同或越界时原样返回', () {
      expect(reorderByInsert([0, 1, 2, 3], 1, 2), [0, 2, 1, 3]);
      expect(reorderByInsert([0, 1, 2, 3], 2, 2), [0, 1, 2, 3]);
      expect(reorderByInsert([0, 1, 2, 3], -1, 2), [0, 1, 2, 3]);
      expect(reorderByInsert([0, 1, 2, 3], 0, 9), [0, 1, 2, 3]);
    });
  });
}
