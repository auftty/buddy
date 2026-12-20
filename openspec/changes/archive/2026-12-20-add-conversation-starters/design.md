# Design

## Context

Пустое состояние целиком отрисовывается в `desktop/app/page.tsx`; состояния `messages` и `status` уже позволяют отличить готовый пустой диалог от записи, ожидания ответа и начатого разговора. Голосовой ход отправляет только аудио и `history`, поэтому локальная подсказка не требует изменения API. Мотивация описана в `proposal.md`, наблюдаемое поведение — в delta-спецификации `spoken-dialogue`.

## Goals / Non-Goals

**Goals:**

- Держать в клиенте достаточно большой, легко расширяемый пул готовых вопросов.
- Обеспечить предсказуемый первый рендер и смену вопроса без немедленного повтора.
- Не связывать подсказку с записью, историей сообщений или бэкендом.

**Non-Goals:**

- Не генерировать, персонализировать или переводить вопросы через AI.
- Не сохранять выбранный вопрос между запусками и не добавлять его в диалог.
- Не вводить выбор темы, уровня сложности или категории.

## Decisions

### Локальный модуль вопросов

Создать `desktop/app/conversation-starters.ts` с экспортируемым неизменяемым массивом из 60 уникальных английских вопросов. Отдельный модуль не перегружает компонент контентом и позволяет расширять список без изменения логики. Альтернатива — запрос к Go/Groq — отклонена как лишний сетевой вызов, источник задержек и сбоев.

Начальный пул:

1. What is your favorite way to spend a weekend?
2. What did you do yesterday evening?
3. What is a place you would like to visit again?
4. What kind of music do you enjoy most?
5. What is a skill you would like to learn?
6. What do you usually do to relax after a busy day?
7. What is your favorite season, and why?
8. What is a movie or series you would recommend?
9. Do you prefer mornings or evenings? Why?
10. What is a food you could eat every week?
11. What is a book or story you remember well?
12. What does your ideal day off look like?
13. Do you enjoy cooking? What do you like to make?
14. What is a small thing that made you happy recently?
15. Would you rather live in a big city or a small town? Why?
16. What is a hobby you enjoyed as a child?
17. How do you usually travel around your city?
18. What is your favorite room in your home?
19. Do you prefer tea or coffee? How do you drink it?
20. What is a tradition you enjoy with your family or friends?
21. What is the most interesting place you have visited?
22. What do you like most about your work or studies?
23. What is something new you tried recently?
24. Do you prefer spending time indoors or outdoors? Why?
25. What kind of weather helps you feel energetic?
26. What is a game you enjoy playing with other people?
27. What is one thing you always take with you when you travel?
28. Would you like to learn another language? Which one?
29. What is a song you like to sing along to?
30. What is your favorite way to celebrate a birthday?
31. Do you like planning trips or being spontaneous? Why?
32. What is a useful habit you would like to develop?
33. What is a childhood memory that makes you smile?
34. What kind of restaurants do you enjoy going to?
35. Do you prefer watching movies at home or at the cinema? Why?
36. What is something you are looking forward to this month?
37. What is a subject you enjoyed learning at school?
38. How do you usually keep in touch with your friends?
39. What is a gift you were happy to receive?
40. Would you rather spend a day at the beach or in the mountains? Why?
41. What is a local place you would show to a visitor?
42. Do you enjoy taking photos? What do you photograph most?
43. What is a simple meal you can prepare without a recipe?
44. What do you usually do on Sunday mornings?
45. What is an activity that helps you clear your mind?
46. Would you rather have more free time or more energy? Why?
47. What is a piece of advice you often find useful?
48. What is something you own that has a special meaning for you?
49. Do you prefer working alone or with a team? Why?
50. What is a festival or public event you would like to attend?
51. What is your favorite way to exercise or stay active?
52. What is a place where you feel especially comfortable?
53. If you could have dinner with anyone, who would you choose?
54. What is a challenge you are proud of overcoming?
55. What would your perfect holiday look like?
56. Do you prefer reading fiction or nonfiction? Why?
57. What is a job you would like to try for one day?
58. What is something you would like to change about your daily routine?
59. If you could learn any instrument, which one would you choose?
60. What is a goal you would like to achieve this year?

### Выбор и смена вопроса

Хранить в `Home` только индекс текущего вопроса, инициализированный нулём. Первый вопрос детерминирован: это исключает расхождение серверного пререндера Next.js и клиентской гидратации и делает начальное состояние воспроизводимым в E2E. Альтернатива — случайный первый вопрос — потребовала бы отложенного выбора после монтирования и не даёт необходимой для задачи выгоды.

Обработчик «Другой вопрос» выбирает случайный индекс равномерно среди всех элементов, кроме текущего. Запрещён только непосредственный повтор; более ранние вопросы могут встретиться снова. Для пула из 60 вопросов не нужны история просмотров или алгоритм перемешивания. `startNewConversation` сбрасывает индекс на ноль вместе с сообщениями.

### Жизненный цикл и доступность UI

Показывать блок подсказки только при `messages.length === 0 && status === 'ready'`. Поэтому он исчезает на время записи и ожидания, не возвращается после успешного хода, но снова доступен, если пустая запись или ошибка оставили диалог пустым. Блок содержит короткий русский поясняющий заголовок, английский вопрос с `lang="en"` и кнопку «Другой вопрос». Существующая кнопка записи остаётся независимой и не меняет своё поведение.

Добавить локальные стили в `globals.css`, сохранив текущую типографику и цветовую палитру. Кнопка остаётся обычным HTML `button`, поэтому существующее исключение кнопок из обработчика пробела продолжает работать. Вопрос не входит в `messages` и `FormData`.

## Risks / Trade-offs

- [Первый вопрос одинаков при каждом запуске] → Кнопка сразу даёт доступ к остальному пулу; это цена отсутствия мерцания и ошибок гидратации.
- [Вопрос может повториться после нескольких переключений] → Исключается только текущий вариант; хранение полной истории просмотров неоправданно усложнило бы подсказку.
- [Пул содержит вопросы разной сложности] → Все вопросы формулируются короткими повседневными конструкциями; выбор уровня сознательно не добавляется.
- [Подсказка вернётся после неуспешной первой попытки] → Это сохраняет помощь именно в пустом диалоге и не изменяет существующий сценарий повтора записи.

## Migration Plan

Изменение ограничено статическим клиентским пакетом и не требует миграции данных или поэтапного развёртывания. Откат выполняется возвратом клиентских файлов; ранее записанные диалоги и API не затрагиваются.
