export type CompanionId = 'alice' | 'bob';

export type Companion = {
  id: CompanionId;
  name: 'Алиса' | 'Боб';
  description: string;
  avatar: string;
};

export const companions: readonly Companion[] = [
  {
    id: 'alice',
    name: 'Алиса',
    description: 'Тёплая и любознательная. Охотно говорит о путешествиях, событиях и впечатлениях.',
    avatar: '/companions/alice.svg',
  },
  {
    id: 'bob',
    name: 'Боб',
    description: 'Спокойный, с лёгкой иронией. Любит разговоры о кино, технологиях и новых идеях.',
    avatar: '/companions/bob.svg',
  },
];

export function companionById(id: CompanionId): Companion {
  return companions.find((companion) => companion.id === id)!;
}
