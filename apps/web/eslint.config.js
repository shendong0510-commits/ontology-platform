// 前端代码检查配置：使用 TypeScript 推荐规则，跳过构建输出与契约生成目录。
import tseslint from 'typescript-eslint';

export default [
  {
    ignores: ['dist/**', 'src/shared/api/generated/**'],
  },
  ...tseslint.configs.recommended,
  {
    files: ['**/*.{ts,tsx}'],
    rules: {
      '@typescript-eslint/consistent-type-imports': [
        'error',
        { prefer: 'type-imports', fixStyle: 'inline-type-imports' },
      ],
    },
  },
];
