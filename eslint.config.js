const names = (list) => list.trim().split(/\s+/);
const all = (level, list) => Object.fromEntries(names(list).map((rule) => [rule, level]));

const errors = `
  block-scoped-var constructor-super default-case-last default-param-last for-direction
  global-require grouped-accessor-pairs guard-for-in no-array-constructor
  no-async-promise-executor no-await-in-loop no-bitwise no-buffer-constructor no-caller
  no-case-declarations no-class-assign no-compare-neg-zero no-const-assign no-constructor-return
  no-continue no-control-regex no-debugger no-delete-var no-dupe-args no-dupe-class-members
  no-dupe-else-if no-dupe-keys no-duplicate-case no-empty no-empty-character-class
  no-empty-pattern no-eval no-ex-assign no-extend-native no-extra-bind no-extra-boolean-cast
  no-extra-label no-fallthrough no-func-assign no-implied-eval no-import-assign
  no-inner-declarations no-invalid-regexp no-irregular-whitespace no-iterator no-label-var
  no-lone-blocks no-lonely-if no-loop-func no-loss-of-precision no-misleading-character-class
  no-multi-assign no-multi-str no-nested-ternary no-new no-new-func no-new-native-nonconstructor
  no-new-require no-new-wrappers no-nonoctal-decimal-escape no-obj-calls no-object-constructor
  no-octal no-octal-escape no-path-concat no-plusplus no-promise-executor-return no-proto
  no-prototype-builtins no-redeclare no-regex-spaces no-script-url no-self-compare no-sequences
  no-setter-return no-shadow no-shadow-restricted-names no-sparse-arrays
  no-template-curly-in-string no-this-before-super no-throw-literal no-undef no-undef-init
  no-unreachable no-unsafe-finally no-unsafe-negation no-unused-labels no-useless-backreference
  no-useless-catch no-useless-computed-key no-useless-concat no-useless-constructor
  no-useless-escape no-useless-return no-var no-void no-with prefer-exponentiation-operator
  prefer-numeric-literals prefer-object-spread prefer-rest-params prefer-spread prefer-template
  radix require-yield symbol-description use-isnan vars-on-top yoda
`;

module.exports = [
  { ignores: ['**/.*/**'] },
  {
    linterOptions: { reportUnusedDisableDirectives: 'off' },
    languageOptions: {
      sourceType: 'commonjs',
      globals: Object.fromEntries(
        [...Object.getOwnPropertyNames(globalThis), '__dirname', '__filename'].map((name) => [
          name,
          'readonly'
        ])
      )
    },
    rules: {
      ...all('error', errors),
      ...all('warn', 'no-console func-names no-constant-condition no-alert'),
      'class-methods-use-this': 'error',
      'new-cap': ['error', { capIsNew: false }],
      'no-restricted-globals': ['error', 'isFinite', 'isNaN'],
      'no-restricted-syntax': [
        'error',
        'ForInStatement',
        'ForOfStatement',
        'LabeledStatement',
        'WithStatement'
      ],
      'no-unused-vars': [
        'error',
        { ignoreRestSiblings: true, argsIgnorePattern: '^_', caughtErrors: 'none' }
      ],
      'prefer-destructuring': ['error', { object: true, array: false }],
      strict: ['error', 'never'],
      'arrow-body-style': ['error', 'as-needed', { requireReturnForObjectLiteral: false }],
      'no-restricted-exports': ['error', { restrictedNamedExports: ['default', 'then'] }],
      'no-useless-rename': [
        'error',
        { ignoreDestructuring: false, ignoreImport: false, ignoreExport: false }
      ],
      'object-shorthand': ['error', 'always', { ignoreConstructors: false, avoidQuotes: true }],
      'prefer-arrow-callback': ['error', { allowNamedFunctions: false, allowUnboundThis: true }],
      'prefer-const': ['error', { destructuring: 'any', ignoreReadBeforeAssign: true }],
      'no-use-before-define': ['error', { functions: true, classes: true, variables: true }],
      camelcase: [
        'error',
        {
          properties: 'never',
          ignoreDestructuring: false,
          ignoreImports: false,
          ignoreGlobals: false
        }
      ],
      'lines-between-class-members': ['error', 'always', { exceptAfterSingleLine: false }],
      'lines-around-directive': ['error', { before: 'always', after: 'always' }],
      'no-unneeded-ternary': ['error', { defaultAssignment: false }],
      'one-var': ['error', 'never'],
      'operator-assignment': ['error', 'always'],
      'spaced-comment': [
        'error',
        'always',
        {
          line: { exceptions: ['-', '+'], markers: ['=', '!', '/'] },
          block: { exceptions: ['-', '+'], markers: ['=', '!', ':', '::'], balanced: true }
        }
      ],
      'unicode-bom': ['error', 'never'],
      'getter-return': ['error', { allowImplicit: true }],
      'no-cond-assign': ['error', 'always'],
      'no-unreachable-loop': ['error', { ignore: [] }],
      'no-unsafe-optional-chaining': ['error', { disallowArithmeticOperators: true }],
      'valid-typeof': ['error', { requireStringLiterals: true }],
      'array-callback-return': [
        'error',
        { allowImplicit: true, checkForEach: false, allowVoid: false }
      ],
      'default-case': ['error', { commentPattern: '^no default$' }],
      'dot-notation': ['error', { allowKeywords: true, allowPattern: '' }],
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      'max-classes-per-file': ['error', 1],
      'no-else-return': ['error', { allowElseIf: false }],
      'no-empty-function': ['error', { allow: ['arrowFunctions', 'functions', 'methods'] }],
      'no-global-assign': ['error', { exceptions: [] }],
      'no-labels': ['error', { allowLoop: false, allowSwitch: false }],
      'no-return-assign': ['error', 'always'],
      'no-self-assign': ['error', { props: true }],
      'no-unused-expressions': [
        'error',
        {
          allowShortCircuit: false,
          allowTernary: false,
          allowTaggedTemplates: false,
          enforceForJSX: false
        }
      ],
      'prefer-promise-reject-errors': ['error', { allowEmptyReject: true }],
      'prefer-regex-literals': ['error', { disallowRedundantWrapping: true }]
    }
  }
];
